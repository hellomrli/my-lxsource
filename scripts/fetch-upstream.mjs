import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { requestText } from './http.mjs'
import { parseMeta, cacheScript, readSnapshot, readJson, atomicWrite, isMain } from './source-state.mjs'
import { AvailabilityError, UNAVAILABLE_EXIT_CODE, upstreamUnavailable } from './availability.mjs'

export const UPSTREAMS = {
  // 核心聚合上游：仅抓取顶层活跃 */latest.js，跳过 site/src 镜像副本与 archive 归档
  pdone: { repo: 'pdone/lx-music-source', branch: 'main', include: [/^[^/]+\/latest\.js$/], exclude: [/^archive\//] },
  // 独立原作者上游（均经实测验证；标记 optional 避免单仓删库阻断其余上游更新）
  lumen: { repo: 'Miao-moe/Lumen-Music-Source', branch: 'main', paths: ['lumen.js'], optional: true },
  dialen: { repo: 'dialen2/lx-music-source', branch: 'main', paths: ['lx-source.js'], optional: true },
  zzy6: { repo: 'zzy6-a/lx-source', branch: 'main', paths: ['xiaoma-music.js'], optional: true },
  jiexiang: { repo: 'haonanren118/jiexiang-Music-Source', branch: 'main', paths: ['杰翔音乐源.js'], optional: true },
  xinghai: { repo: 'cdyUuu/lx-music-xinghai-source', branch: 'main', optional: true },
  lingeng: { repo: 'Lingeng27/lx-music-1010-source', branch: 'main', paths: ['1010.js', '1010-mobile.js'], optional: true },
  hebijunge: { repo: 'hebijunge/musicfree-plugins', branch: 'master', paths: ['plugins/lx.plugin.js'], optional: true },
  // 社区活跃精选汇总上游（替代已 404 的 shellsec，提供宇宙音源、墨澜、回避聚合等补充）
  shanelee: { repo: 'ShaneLee-9/lx-music-source-merge', branch: 'master', include: [/^checked\/.*\.js$/], maxScripts: 60, optional: true },
  tzo132: { repo: 'tzo132/zeemusic-sources', branch: 'main', include: [/^sources\/.*\.js$/], optional: true },
  younger: { repo: 'younger-lgte1/lx-music-source', branch: 'main', optional: true },
  lxs: { repo: 'hwxlikemi/lxs', branch: 'main', optional: true },
}
const encodePath = value => value.split('/').map(encodeURIComponent).join('/')
const toRegexList = value => !value ? [] : (Array.isArray(value) ? value : [value]).map(item =>
  item instanceof RegExp ? item : new RegExp(item))
const DEFAULT_RETRY_DELAYS = [500, 1200, 2500, 4500]
const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE'])

function transientDownloadError(error) {
  if (TRANSIENT_CODES.has(error?.code) || error?.name === 'AbortError') return true
  if (error instanceof AggregateError && error.errors.length) return error.errors.every(transientDownloadError)
  return /^(?:Download )?HTTP (?:408|425|429|502|503|504)(?:\b|$)/.test(error?.message || '') ||
    /^HTTP (?:deadline exceeded|body interrupted)$/.test(error?.message || '')
}

async function downloadWithRetry(download, url, options, { retryDelays, wait }) {
  for (let attempt = 0; ; attempt++) {
    try { return await download(url, options) }
    catch (error) {
      if (attempt >= retryDelays.length || !transientDownloadError(error)) throw error
      await wait(retryDelays[attempt])
    }
  }
}

export function discoverPaths(paths, cfg = {}) {
  const repo = cfg.repo || 'upstream'
  const maxScripts = Number.isInteger(cfg.maxScripts) && cfg.maxScripts > 0 ? cfg.maxScripts : 40
  let candidates
  if (Array.isArray(cfg.paths) && cfg.paths.length) {
    const available = new Set(paths)
    const missing = cfg.paths.filter(p => !available.has(p))
    if (missing.length) throw new Error(`Missing configured scripts in ${repo}: ${missing.join(', ')}`)
    candidates = [...new Set(cfg.paths)]
  } else {
    const includes = toRegexList(cfg.include)
    const excludes = toRegexList(cfg.exclude)
    const matched = paths.filter(p => p.endsWith('.js') && !excludes.some(re => re.test(p)))
    if (includes.length) {
      candidates = matched.filter(p => includes.some(re => re.test(p)))
    } else {
      candidates = matched.filter(p => /(^|\/)latest\.js$/.test(p))
      if (!candidates.length) candidates = matched.filter(p => !/^(src|node_modules)\//.test(p))
    }
  }
  if (!candidates.length) throw new Error(`No scripts matched discovery rules in ${repo}`)
  if (candidates.length > maxScripts) throw new Error(`Too many scripts in ${repo}; explicit discovery rules required`)
  return candidates.sort()
}

async function fetchRepo(key, cfg, { download, cacheDir, githubHeaders, previousSources }) {
  const { repo, branch } = cfg
  const commitInfo = JSON.parse(await download(`https://api.github.com/repos/${repo}/commits/${branch}`, { headers: githubHeaders }))
  const commit = commitInfo.sha
  if (!/^[a-f0-9]{40}$/.test(commit || '')) throw new Error(`Invalid commit for ${repo}`)
  const tree = JSON.parse(await download(`https://api.github.com/repos/${repo}/git/trees/${commit}?recursive=1`, { headers: githubHeaders }))
  if (tree.truncated) throw new Error(`Incomplete Git tree for ${repo}`)
  const paths = (tree.tree || []).filter(entry => entry.type === 'blob').map(entry => entry.path)
  const candidates = discoverPaths(paths, cfg)
  const sources = {}
  for (const scriptPath of candidates) {
    const id = `${key}:${scriptPath}`
    const url = `https://raw.githubusercontent.com/${repo}/${commit}/${encodePath(scriptPath)}`
    let code
    try {
      code = await download(url, { headers: { 'User-Agent': 'my-lxsource' }, maxBytes: 2097152 })
    } catch (error) {
      const prev = previousSources?.[id]
      if (transientDownloadError(error) && prev && prev.repo === repo && prev.commit === commit &&
        prev.path === scriptPath && /^[a-f0-9]{64}$/.test(prev.sha256 || '')) {
        code = await readSnapshot(prev, { cacheDir, download: async () => { throw error } })
      } else throw error
    }
    if (!code.trim()) throw new Error(`Empty source ${repo}:${scriptPath}`)
    const hash = await cacheScript(code, cacheDir)
    const meta = parseMeta(code)
    sources[id] = {
      repo, branch, commit, path: scriptPath, url, sha256: hash, size: Buffer.byteLength(code),
      name: meta.name || scriptPath, version: meta.version || '', author: meta.author || '',
    }
  }
  return { sources, head: { repo, branch, commit, date: commitInfo.commit?.committer?.date || null } }
}

export async function fetchUpstream({ upstreams = UPSTREAMS, download = requestText,
  cacheDir = '.cache/sources', githubToken = process.env.GITHUB_TOKEN || '',
  retryDelays = download === requestText ? DEFAULT_RETRY_DELAYS : [], wait = delay, previousSources } = {}) {
  const githubHeaders = { 'User-Agent': 'my-lxsource', Accept: 'application/vnd.github+json' }
  if (githubToken) githubHeaders.Authorization = `Bearer ${githubToken}`
  const resilientDownload = retryDelays.length
    ? (url, options) => downloadWithRetry(download, url, options, { retryDelays, wait })
    : download
  const sources = {}, heads = {}, failures = [], warnings = []
  let unavailable = true
  for (const [key, cfg] of Object.entries(upstreams)) {
    try {
      const result = await fetchRepo(key, cfg, { download: resilientDownload, cacheDir, githubHeaders, previousSources })
      Object.assign(sources, result.sources)
      heads[key] = result.head
    } catch (error) {
      if (cfg.optional && upstreamUnavailable(error)) {
        warnings.push({ upstream: key, repo: cfg.repo, message: error.message })
        console.warn(`Optional upstream ${key} (${cfg.repo}) unavailable: ${error.message}`)
        continue
      }
      failures.push(`${key}: ${error.message}`)
      if (!upstreamUnavailable(error)) unavailable = false
    }
  }
  // A network failure on a required upstream is not evidence that sources were deleted.
  if (failures.length) {
    const message = `Incomplete upstream snapshot; previous state preserved\n${failures.join('\n')}`
    if (unavailable) throw new AvailabilityError('fetch', message)
    throw new Error(message)
  }
  if (!Object.keys(sources).length) {
    const detail = warnings.map(w => `${w.upstream}: ${w.message}`).join('\n')
    if (warnings.length) throw new AvailabilityError('fetch', `All configured upstreams unavailable; previous state preserved\n${detail}`)
    throw new Error('No upstream sources discovered; previous state preserved')
  }
  return { heads, sources, warnings, discovered: Object.keys(sources) }
}

export function diffState(prev, cur) {
  const changes = { added: [], updated: [], removed: [], unchanged: [] }
  const before = prev?.sources || {}, after = cur?.sources || {}
  for (const [key, value] of Object.entries(after)) {
    if (!before[key]) changes.added.push(key)
    else if (before[key].sha256 !== value.sha256) changes.updated.push(key)
    else changes.unchanged.push(key)
  }
  for (const key of Object.keys(before)) if (!after[key]) changes.removed.push(key)
  return changes
}

export async function runFetch(options = {}) {
  const statePath = options.statePath || 'state.json'
  const previous = await readJson(statePath, {})
  const snapshot = await fetchUpstream({ ...options, previousSources: previous?.sources })
  const changes = diffState(previous, snapshot)
  const state = { schemaVersion: 2, runId: randomUUID(), lastRun: new Date().toISOString(),
    heads: snapshot.heads, sources: snapshot.sources, changes,
    ...(snapshot.warnings.length ? { warnings: snapshot.warnings } : {}) }
  await atomicWrite(statePath, JSON.stringify(state, null, 2) + '\n')
  const warnNote = snapshot.warnings.length ? `; ${snapshot.warnings.length} optional upstream warning(s)` : ''
  console.log(`Discovered ${snapshot.discovered.length} sources; added ${changes.added.length}, updated ${changes.updated.length}, removed ${changes.removed.length}${warnNote}`)
  return state
}

if (isMain(import.meta.url)) {
  try { await runFetch() }
  catch (error) { console.error(error.message); process.exitCode = error instanceof AvailabilityError ? UNAVAILABLE_EXIT_CODE : 1 }
}
