import fs from 'node:fs/promises'
import vm from 'node:vm'
import path from 'node:path'
import { loadSource } from './lx-runtime.mjs'
import { sniffAudio, qualityMatchesAudio, audioContentTypeAllowed } from './audio.mjs'
import { boundedNumber } from './http.mjs'
import { playbackPolicy } from './playback-policy.mjs'
import { normalizeProbes } from './probes.mjs'
import { validateMerged, playbackMarkdown } from './validate-merged.mjs'
import { PLATFORMS, QUALITIES, sha256, readSnapshot, parseMeta, normalizeSources,
  readJson, atomicWrite, pool, isMain } from './source-state.mjs'
import { AvailabilityError, UNAVAILABLE_EXIT_CODE } from './availability.mjs'

const PLATFORM_NAMES = { wy: '网易云音乐', tx: 'QQ音乐', kw: '酷我音乐', kg: '酷狗音乐', mg: '咪咕音乐' }
const safeJson = value => JSON.stringify(value, null, 2).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
const commentValue = value => String(value).replace(/\*\//g, '* /').replace(/[\r\n\u2028\u2029]+/g, ' ')

export function validateReport(state, report, { now = Date.now(), maxAgeMs = 86400000, policy } = {}) {
  if (state?.schemaVersion !== 2 || report?.schemaVersion !== 3 || !state.runId || state.runId !== report.runId) {
    throw new Error('Health report does not match this source snapshot; run fetch and health again')
  }
  const probes = normalizeProbes(report.probes)
  for (const key of ['requestTimeoutMs', 'verifyTimeoutMs']) {
    if (!Number.isInteger(report.policy?.[key]) || report.policy[key] < 1 || report.policy[key] > 60000 ||
      (policy && policy[key] !== report.policy[key])) throw new Error('Health and playback timeout policies differ; run health again')
  }
  const generated = Date.parse(report.generatedAt)
  const fetched = Date.parse(state.lastRun)
  if (!Number.isFinite(generated) || !Number.isFinite(fetched) || generated < fetched ||
    generated > now + 60000 || now - generated > maxAgeMs) throw new Error('Health report is stale or has an invalid timestamp')
  const ids = Object.keys(state.sources || {})
  if (ids.length !== Object.keys(report.sourceHashes || {}).length || ids.some(id =>
    !/^[a-f0-9]{64}$/.test(state.sources[id].sha256 || '') || state.sources[id].sha256 !== report.sourceHashes[id])) {
    throw new Error('Source hashes changed since the health check')
  }
  if (!Array.isArray(report.results) || !report.results.length) throw new Error('Health report has no results')
  if (report.results.length !== ids.length * Object.values(probes).flat().length * QUALITIES.length) {
    throw new Error('Health report has an incomplete source/platform/quality/probe matrix')
  }
  const seen = new Set()
  for (const result of report.results) {
    if (!result || typeof result.source !== 'string' || !Object.hasOwn(state.sources, result.source) ||
      result.sha256 !== state.sources[result.source].sha256 ||
      !PLATFORMS.includes(result.platform) || !QUALITIES.includes(result.quality) ||
      !probes[result.platform]?.some(probe => probe.id === result.probeId)) {
      throw new Error('Invalid or unverified health result')
    }
    if (['l1', 'l2', 'l3'].some(key => typeof result[key] !== 'boolean') ||
      (result.skipped !== undefined && typeof result.skipped !== 'boolean')) {
      throw new Error('Health result flags must be boolean')
    }
    if ((result.l2 && !result.l1) || (result.l3 && !result.l2) ||
      (result.skipped && (result.l1 || result.l2 || result.l3))) {
      throw new Error('Inconsistent L1/L2/L3 health result')
    }
    const key = JSON.stringify([result.source, result.platform, result.quality, result.probeId])
    if (seen.has(key)) throw new Error('Duplicate source/platform/quality/probe health result')
    seen.add(key)
  }
}

/** Same-brand scripts differing only by suffix/version share one brand key. */
export const brandKey = value => String(value || '').toLowerCase()
  .replace(/\.js$/, '')
  .replace(/[（(【\[][^）)】\]]*(?:手机版|桌面版|洛雪版|洛雪兼容版|修复版?|二改|整合版|聚合音源|聚合|免费版|公益版|测试版|qq|beta)[^）)】\]]*[）)】\]]/gi, '')
  .replace(/[-_\s]*(?:pro|plus|mobile|手机版|桌面版|洛雪兼容版|洛雪版|修复版|公益版)\s*$/i, '')
  .replace(/[-_\s]*(?:v?\d+(?:\.\d+)*)\s*$/i, '')
  .replace(/[-_\s]*(?:pro|plus|mobile|手机版|桌面版|洛雪兼容版|洛雪版|修复版|公益版)\s*$/i, '')
  .replace(/[-_\s]*(?:聚合音源|聚合音乐源|音乐源|聚合源|音源)\s*$/i, '')
  .replace(/[\s\-_·]+/g, '')

const versionParts = value => {
  const match = String(value || '').match(/\d+(?:\.\d+)*/)
  return match ? match[0].split('.').map(Number) : null
}

const compareVersions = (a, b) => {
  const left = versionParts(a), right = versionParts(b)
  if (!left || !right) return left ? 1 : right ? -1 : 0
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] || 0) - (right[i] || 0)
    if (diff) return diff
  }
  return 0
}

const passRate = sub => {
  const rates = Object.values(sub.reliability || {}).flatMap(Object.values)
  return rates.length ? rates.reduce((sum, n) => sum + n, 0) / rates.length : 0
}
const coverageRank = (a, b) => Object.keys(b.healthy).length - Object.keys(a.healthy).length || passRate(b) - passRate(a) ||
  Object.values(b.healthy).flat().length - Object.values(a.healthy).flat().length

const healthyCombos = sub => PLATFORMS.flatMap(platform => (sub.healthy[platform] || []).map(quality => `${platform}:${quality}`))

/**
 * Select up to maxSources within byte budgets. Prioritize filling missing or
 * single-source platform/quality combinations so rare coverage (e.g. tx/mg/flac24bit)
 * is not crowded out by redundant multi-platform sources, then fill remaining slots
 * by overall coverage rank.
 */
export function selectSources(preferred, { maxSources = 0, maxSourceBytes = 0, maxEmbedBytes = 0,
  minRedundancy = 2, warn = console.warn } = {}) {
  const eligible = []
  for (const sub of preferred) {
    if (maxSourceBytes && sub.bytes > maxSourceBytes) {
      warn(`Skipping ${sub.key}: per-source budget exceeded`)
      continue
    }
    eligible.push(sub)
  }
  const comboMap = new Map(eligible.map(sub => [sub, healthyCombos(sub)]))
  const coverage = new Map()
  for (const combos of comboMap.values()) for (const combo of combos) coverage.set(combo, 0)
  const remaining = [...eligible]
  const selected = []
  let embedBytes = 0
  while (remaining.length && (!maxSources || selected.length < maxSources)) {
    const fitting = remaining.filter(sub => !maxEmbedBytes || embedBytes + sub.bytes <= maxEmbedBytes)
    if (!fitting.length) break
    let chosen = null
    for (let target = 0; target < minRedundancy && !chosen; target++) {
      let bestGain = 0
      for (const sub of fitting) {
        let gain = 0
        for (const combo of comboMap.get(sub)) if (coverage.get(combo) === target) gain++
        if (gain > bestGain) { bestGain = gain; chosen = sub }
      }
    }
    if (!chosen) chosen = fitting[0]
    selected.push(chosen)
    embedBytes += chosen.bytes
    remaining.splice(remaining.indexOf(chosen), 1)
    for (const combo of comboMap.get(chosen)) coverage.set(combo, coverage.get(combo) + 1)
  }
  if (!maxSources || selected.length < maxSources) {
    for (const sub of remaining) {
      if (maxEmbedBytes && embedBytes + sub.bytes > maxEmbedBytes) {
        warn(`Skipping ${sub.key}: embedded source budget exceeded`)
      }
    }
  }
  return selected.sort((a, b) => coverageRank(a, b) || a.key.localeCompare(b.key))
}

export function buildDeclarations(subs) {
  const sources = {}
  for (const p of PLATFORMS) {
    const qualitys = QUALITIES.filter(q => subs.some(s => s.healthy[p]?.includes(q)))
    if (qualitys.length) sources[p] = { name: PLATFORM_NAMES[p], type: 'music', actions: ['musicUrl'], qualitys }
  }
  return sources
}

export function renderSource(template, subs, config = {}, generatedAt = new Date().toISOString()) {
  const sources = buildDeclarations(subs)
  const policy = playbackPolicy(config)
  if (!Object.keys(sources).length) throw new Error('No verified platform/quality combinations')
  const values = {
    NAME: commentValue(config.name || '聚合音源'),
    DESCRIPTION: commentValue(config.description || `内嵌 ${subs.length} 个可用音源`),
    VERSION: commentValue(config.version || generatedAt.slice(0, 10)),
    AUTHOR: commentValue(config.author || 'hellomrli'), HOMEPAGE: commentValue(config.homepage || ''),
    GENERATED_AT: commentValue(generatedAt), SUB_NAMES: commentValue(subs.map(s => s.name).join(' / ')),
    SUBS_JSON: safeJson(subs), SOURCES_JSON: safeJson(sources),
    // Function literals are parsed with the script, even when runtime eval/Function is disabled.
    SUB_RUNNERS: '[\n' + subs.map(sub => 'function(scope) {\nwith (scope) {\nreturn (function() {\n' +
      sub.code + '\n}).call(this)\n}\n}').join(',\n') + '\n]',
    INIT_TIMEOUT_MS: String(boundedNumber(config.embed?.initTimeoutMs, 30000)),
    REQUEST_TIMEOUT_MS: String(policy.requestTimeoutMs),
    TOTAL_TIMEOUT_MS: String(policy.totalTimeoutMs),
    VERIFY_TIMEOUT_MS: String(policy.verifyTimeoutMs),
    COOLDOWN_MS: String(policy.cooldownMs),
    AUDIO_HELPERS: [sniffAudio, qualityMatchesAudio, audioContentTypeAllowed].map(fn => fn.toString()).join('\n\n'),
  }
  const script = template.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => {
    if (!(key in values)) throw new Error(`Unknown template placeholder ${key}`)
    return values[key]
  })
  new vm.Script(script, { filename: 'merged-source.js' })
  return script
}

export async function buildSource({ statePath = 'state.json', reportPath = 'reports/health.json',
  outputPath = 'dist/merged-source.js', templatePath = 'templates/merged-source.js',
  cacheDir = '.cache/sources', config, load = loadSource, verify, now = Date.now() } = {}) {
  const cfg = config || await readJson('config.json', {})
  if ((cfg.mode || 'embed') !== 'embed') throw new Error('Only embed mode is supported')
  const state = await readJson(statePath), report = await readJson(reportPath)
  validateReport(state, report, { now, maxAgeMs: boundedNumber(cfg.embed?.maxReportAgeMs, 86400000, 1, 86400000), policy: playbackPolicy(cfg) })
  const healthy = new Map()
  for (const result of report.results) {
    if (!result.l3) continue
    // Aliases of identical code share one initialization and one source-limit slot.
    const hash = state.sources[result.source].sha256
    let item = healthy.get(hash)
    if (!item) { item = { id: result.source, healthy: {}, passed: new Map(), reliability: {} }; healthy.set(hash, item) }
    else if (result.source.localeCompare(item.id) < 0) item.id = result.source
    const qualitys = item.healthy[result.platform] ||= []
    if (!qualitys.includes(result.quality)) qualitys.push(result.quality)
    const key = `${result.platform}:${result.quality}`
    if (!item.passed.has(key)) item.passed.set(key, new Set())
    item.passed.get(key).add(result.probeId)
    const rates = item.reliability[result.platform] ||= {}
    rates[result.quality] = item.passed.get(key).size / report.probes[result.platform].length
  }
  const candidates = [...healthy.values()].sort((a, b) => coverageRank(a, b) || a.id.localeCompare(b.id))
  const maxSources = boundedNumber(cfg.embed?.maxSources, 0, 1, 40)
  // A sub-source appears twice in the artifact (metadata and runner), so budget by its source size.
  const maxEmbedBytes = boundedNumber(cfg.embed?.maxEmbedBytes, 0, 0, 8 * 1024 * 1024)
  const maxSourceBytes = boundedNumber(cfg.embed?.maxSourceBytes, 0, 0, 8 * 1024 * 1024)
  if (!candidates.length) throw new Error('No L3-passing sources; previous artifact preserved')
  const loaded = await pool(candidates, 3, async candidate => {
    const entry = state.sources[candidate.id]
    const code = await readSnapshot(entry, { cacheDir })
    let rt
    try {
      rt = await load(code, { timeoutMs: boundedNumber(cfg.embed?.probeTimeoutMs, 15000), allowCodeGeneration: false })
      if (rt.error || rt.closed) throw new Error(`Build-time initialization failed: ${rt.error || 'sandbox closed'}`)
      const declared = normalizeSources(rt.sources)
      const verified = {}
      for (const p of PLATFORMS) {
        const qualitys = QUALITIES.filter(q => candidate.healthy[p]?.includes(q) && declared[p]?.qualitys.includes(q))
        if (qualitys.length) verified[p] = qualitys
      }
      if (!Object.keys(verified).length) throw new Error('No health-tested qualities are still declared')
      const meta = parseMeta(code)
      return { key: candidate.id, name: meta.name || entry.name || candidate.id, version: meta.version || '',
        description: meta.description || '', author: meta.author || '', homepage: meta.homepage || '',
        sha256: sha256(code), bytes: Buffer.byteLength(code), healthy: verified, reliability: candidate.reliability, code }
    } catch (error) { console.warn(`Skipping ${candidate.id}: ${error.message}`); return null }
    finally { rt?.dispose() }
  })
  const brands = new Map()
  for (const sub of loaded.filter(Boolean)) {
    const key = brandKey(sub.name)
    const group = brands.get(key) || []
    group.push(sub)
    brands.set(key, group)
  }
  // Only the newest usable version of each brand is embedded; a newest version that failed
  // to initialize is absent from `loaded`, so the next usable version takes its place.
  const preferred = [...brands.values()].map(group => {
    group.sort((a, b) => compareVersions(b.version, a.version) || coverageRank(a, b) || a.key.localeCompare(b.key))
    return group[0]
  }).sort((a, b) => coverageRank(a, b) || a.key.localeCompare(b.key))
  const subs = selectSources(preferred, { maxSources, maxSourceBytes, maxEmbedBytes })
  if (!subs.length) throw new Error('All candidate sources failed validation; previous artifact preserved')
  for (const sub of subs) delete sub.bytes
  const template = await fs.readFile(templatePath, 'utf8')
  const output = renderSource(template, subs, cfg, new Date(now).toISOString())
  // Validate the exact artifact on both supported host paths before publishing any output.
  const validation = await validateMerged(output, buildDeclarations(subs), { probes: report.probes, config: cfg, load, verify,
    onReport: async validation => {
      await atomicWrite(path.join(path.dirname(reportPath), 'playback.json'), JSON.stringify(validation, null, 2) + '\n')
      await atomicWrite(path.join(path.dirname(reportPath), 'playback.md'), playbackMarkdown(validation))
    },
  })
  await atomicWrite(outputPath, output)
  console.log(`Built ${subs.length} sources, ${Object.keys(buildDeclarations(subs)).length} verified platforms, ${Buffer.byteLength(output)} bytes`)
  return { subs, sources: buildDeclarations(subs), output, validation }
}

if (isMain(import.meta.url)) {
  try { await buildSource() }
  catch (error) { console.error(error.message); process.exitCode = error instanceof AvailabilityError ? UNAVAILABLE_EXIT_CODE : 1 }
}
