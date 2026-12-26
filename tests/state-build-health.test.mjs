import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import { PLATFORMS, QUALITIES, sha256, cacheScript, readSnapshot, normalizeSources, parseMeta } from '../scripts/source-state.mjs'
import { runFetch, diffState } from '../scripts/fetch-upstream.mjs'
import { buildSource, validateReport, renderSource, selectSources, brandKey } from '../scripts/build-source.mjs'
import { PROBES, testOne, runHealth, healthMarkdown } from '../scripts/test-sources.mjs'
import { normalizeProbes } from '../scripts/probes.mjs'
import { playbackPolicy } from '../scripts/playback-policy.mjs'
import { loadSource, verifyAudioUrl } from '../scripts/lx-runtime.mjs'
import { AvailabilityError } from '../scripts/availability.mjs'
import { ROOT, tempDir, sourceCode, mp3, server } from './helpers.mjs'

const successfulProbe = async () => ({ ok: true, connected: true, status: 206, magic: 'mp3(ID3)', bytes: 4096 })
const runtimeStub = sources => ({ error: null, sources, dispose() {}, callMusicUrl: async () => 'https://example.test/audio.mp3' })
const fixtureRequest = async url => ({ statusCode: 200, headers: { 'content-type': 'audio/mpeg' }, raw: mp3(), url })

function healthResults(source, hash, healthy = [['wy', '320k']]) {
  return PLATFORMS.flatMap(platform => QUALITIES.flatMap(quality => normalizeProbes()[platform].map(probe => {
    const ok = healthy.some(([p, q]) => p === platform && q === quality)
    return { source, sha256: hash, platform, quality, probeId: probe.id, l1: ok, l2: ok, l3: ok, skipped: !ok }
  })))
}

async function buildFixture(t, code = sourceCode("return 'https://example.test/good.mp3';")) {
  const dir = await tempDir(t), cacheDir = path.join(dir, 'cache')
  const hash = await cacheScript(code, cacheDir)
  const runId = 'fixture-run', now = Date.now()
  const entry = { sha256: hash, commit: 'a'.repeat(40), url: `https://example.test/${'a'.repeat(40)}/source.js` }
  const state = { schemaVersion: 2, runId, lastRun: new Date(now - 1000).toISOString(), sources: { fixture: entry } }
  const report = { schemaVersion: 3, runId, generatedAt: new Date(now).toISOString(), sourceHashes: { fixture: hash },
    probes: normalizeProbes(), policy: playbackPolicy(),
    results: healthResults('fixture', hash) }
  const statePath = path.join(dir, 'state.json'), reportPath = path.join(dir, 'health.json')
  const outputPath = path.join(dir, 'merged.js')
  await fs.writeFile(statePath, JSON.stringify(state))
  await fs.writeFile(reportPath, JSON.stringify(report))
  return { dir, cacheDir, state, report, statePath, reportPath, outputPath, now,
    templatePath: path.join(ROOT, 'templates/merged-source.js'), config: { embed: { initTimeoutMs: 500, probeTimeoutMs: 1000 } },
    load: (script, options) => loadSource(script, { ...options, request: fixtureRequest }), verify: successfulProbe }
}

async function addBuildSource(f, id, code, healthy) {
  const hash = await cacheScript(code, f.cacheDir)
  f.state.sources[id] = { ...f.state.sources.fixture, sha256: hash }
  f.report.sourceHashes[id] = hash
  f.report.results.push(...healthResults(id, hash, healthy))
  await fs.writeFile(f.statePath, JSON.stringify(f.state))
  await fs.writeFile(f.reportPath, JSON.stringify(f.report))
}

test('fetch pins source downloads to each repository commit and stores content-addressed snapshots', async t => {
  const dir = await tempDir(t), commit = 'a'.repeat(40), calls = []
  const state = await runFetch({ statePath: path.join(dir, 'state.json'), cacheDir: path.join(dir, 'cache'),
    upstreams: { mock: { repo: 'owner/repo', branch: 'main' } },
    download: async url => {
      calls.push(url)
      if (url.includes('/commits/')) return JSON.stringify({ sha: commit, commit: { committer: { date: '2026-10-21' } } })
      if (url.includes('/git/trees/')) return JSON.stringify({ tree: [{ type: 'blob', path: '中文/latest.js' }] })
      return sourceCode("return 'https://example.test/audio.mp3';")
    },
  })
  const entry = state.sources['mock:中文/latest.js']
  assert.equal(entry.commit, commit)
  assert.match(entry.url, new RegExp('/' + commit + '/'))
  assert.ok(entry.url.includes('%E4%B8%AD%E6%96%87'))
  assert.ok(calls.every(url => !url.includes('/main/') || url.includes('/commits/')))
  assert.equal(sha256(await fs.readFile(path.join(dir, 'cache', `${entry.sha256}.js`))), entry.sha256)
  assert.deepEqual(diffState(state, state).unchanged, ['mock:中文/latest.js'])
})

test('partial upstream failure preserves previous state instead of reporting removals', async t => {
  const dir = await tempDir(t), statePath = path.join(dir, 'state.json')
  const previous = '{"sources":{"keep":{"sha256":"old"}}}\n'
  await fs.writeFile(statePath, previous)
  await assert.rejects(runFetch({ statePath, upstreams: { mock: { repo: 'owner/repo', branch: 'main' } },
    download: async () => { throw new Error('HTTP 503') } }), /previous state preserved/)
  assert.equal(await fs.readFile(statePath, 'utf8'), previous)
})

test('GitHub authentication is restricted to API discovery and stays out of snapshots', async t => {
  const dir = await tempDir(t), commit = 'a'.repeat(40)
  const previousToken = process.env.GITHUB_TOKEN
  process.env.GITHUB_TOKEN = 'fixture-env-github-token'
  t.after(() => {
    if (previousToken === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = previousToken
  })
  for (const [githubToken, expectedToken] of [['', ''], ['fixture-github-token', 'fixture-github-token'],
    [undefined, 'fixture-env-github-token']]) {
    const calls = []
    const statePath = path.join(dir, 'state.json'), cacheDir = path.join(dir, 'cache')
    const snapshot = await runFetch({ githubToken, statePath, cacheDir,
      upstreams: { mock: { repo: 'owner/repo', branch: 'main' } },
      download: async (url, options) => {
        calls.push({ url, headers: options.headers })
        if (url.includes('/commits/')) return JSON.stringify({ sha: commit })
        if (url.includes('/git/trees/')) return JSON.stringify({ tree: [{ type: 'blob', path: 'latest.js' }] })
        return sourceCode("return 'https://example.test/audio.mp3';")
      },
    })
    const apiCalls = calls.filter(call => new URL(call.url).hostname === 'api.github.com')
    assert.equal(apiCalls.length, 2)
    for (const call of apiCalls) assert.equal(call.headers.Authorization, expectedToken ? `Bearer ${expectedToken}` : undefined)
    const rawCalls = calls.filter(call => new URL(call.url).hostname === 'raw.githubusercontent.com')
    assert.equal(rawCalls.length, 1)
    assert.ok(rawCalls.every(call => !Object.keys(call.headers).some(key => key.toLowerCase() === 'authorization')))
    const saved = await fs.readFile(statePath, 'utf8')
    const cached = await fs.readFile(path.join(cacheDir, `${snapshot.sources['mock:latest.js'].sha256}.js`), 'utf8')
    for (const token of ['fixture-github-token', 'fixture-env-github-token']) {
      assert.ok(!saved.includes(token))
      assert.ok(!cached.includes(token))
    }
  }
})

test('snapshot hash mismatches fail closed; mutable branch URLs are never used', async t => {
  const dir = await tempDir(t), commit = 'a'.repeat(40), code = 'expected'
  const entry = { sha256: sha256(code), commit, url: `https://example.test/${commit}/source.js` }
  await assert.rejects(readSnapshot(entry, { cacheDir: dir, download: async () => 'changed' }), /SHA256 mismatch/)
  await assert.rejects(readSnapshot({ sha256: sha256(code), url: 'https://example.test/main/source.js' },
    { cacheDir: dir, download: async () => { throw new Error('must not download') } }), /not pinned/)
})

test('stale reports, changed run IDs, and source hashes are rejected', async t => {
  const f = await buildFixture(t)
  validateReport(f.state, f.report, { now: f.now })
  assert.throws(() => validateReport(f.state, { ...f.report, runId: 'different' }), /does not match/)
  assert.throws(() => validateReport(f.state, { ...f.report, generatedAt: '2020-01-01' }), /stale/)
  assert.throws(() => validateReport(f.state, { ...f.report, sourceHashes: { fixture: 'b'.repeat(64) } }), /hashes changed/)
  assert.throws(() => validateReport(f.state, { ...f.report,
    results: f.report.results.map(r => r.l3 ? { ...r, l2: false } : r) }), /Inconsistent/)
})

test('incomplete and duplicate health matrices are rejected', async t => {
  const f = await buildFixture(t)
  assert.throws(() => validateReport(f.state, { ...f.report, results: f.report.results.slice(1) }), /incomplete/i)
  const duplicate = [...f.report.results]
  duplicate[1] = { ...duplicate[0] }
  assert.throws(() => validateReport(f.state, { ...f.report, results: duplicate }), /duplicate/i)
})

test('health flags must be booleans and follow L1 to L3 without skipped successes', async t => {
  const f = await buildFixture(t)
  for (const field of ['l1', 'l2', 'l3']) {
    for (const value of ['false', 1, null]) {
      assert.throws(() => validateReport(f.state, { ...f.report,
        results: f.report.results.map(r => r.l3 ? { ...r, [field]: value } : r) }), /boolean/i)
    }
  }
  for (const flags of [{ l1: false, l2: true, l3: false }, { skipped: true }]) {
    assert.throws(() => validateReport(f.state, { ...f.report,
      results: f.report.results.map(r => r.l3 ? { ...r, ...flags } : r) }), /Inconsistent/)
  }
})

test('clean build uses exactly the tested snapshot and validates the merged artifact', async t => {
  const f = await buildFixture(t)
  const result = await buildSource(f)
  assert.deepEqual(Object.keys(result.sources), ['wy'])
  assert.deepEqual(result.sources.wy.qualitys, ['320k'])
  assert.equal(result.subs[0].sha256, f.state.sources.fixture.sha256)
  new vm.Script(await fs.readFile(f.outputPath, 'utf8'))
})

test('build-time script failure is not embedded and does not overwrite the last good artifact', async t => {
  const f = await buildFixture(t, "throw new Error('broken source')")
  await fs.writeFile(f.outputPath, 'previous good artifact')
  await assert.rejects(buildSource(f), error => {
    assert.ok(!(error instanceof AvailabilityError))
    assert.match(error.message, /All candidate sources failed/)
    return true
  })
  assert.equal(await fs.readFile(f.outputPath, 'utf8'), 'previous good artifact')
})

test('identical scripts are embedded once while preserving healthy coverage from every alias', async t => {
  const f = await buildFixture(t)
  const code = await readSnapshot(f.state.sources.fixture, { cacheDir: f.cacheDir })
  await addBuildSource(f, 'alias', code, [['mg', '320k']])
  const loaded = { wy: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] },
    mg: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } }
  let sourceLoads = 0
  const result = await buildSource({ ...f, load: async script => {
    if (script === code) sourceLoads++
    return runtimeStub(loaded)
  } })
  assert.equal(result.subs.length, 1)
  assert.deepEqual(Object.keys(result.sources), ['wy', 'mg'])
  assert.equal(sourceLoads, 1)
})

test('duplicate scripts do not consume maxSources slots', async t => {
  const f = await buildFixture(t)
  const code = await readSnapshot(f.state.sources.fixture, { cacheDir: f.cacheDir })
  await addBuildSource(f, 'alias', code)
  await addBuildSource(f, 'z-good', sourceCode("return 'https://example.test/other.mp3';"))
  f.config.embed.maxSources = 2
  const result = await buildSource(f)
  assert.equal(result.subs.length, 2)
  assert.equal(new Set(result.subs.map(s => s.sha256)).size, 2)
})

test('embedded byte budgets skip oversized sources without blocking smaller ones', async t => {
  const big = sourceCode("return 'https://example.test/big.mp3';") + '\n//' + 'x'.repeat(4096)
  const f = await buildFixture(t, big)
  await addBuildSource(f, 'z-small', sourceCode("return 'https://example.test/small.mp3';"))
  f.config.embed.maxSourceBytes = 2048
  const single = await buildSource(f)
  assert.deepEqual(single.subs.map(s => s.key), ['z-small'])
  f.config.embed.maxSourceBytes = 0
  f.config.embed.maxEmbedBytes = Buffer.byteLength(big)
  const total = await buildSource(f)
  assert.deepEqual(total.subs.map(s => s.key), ['fixture'])
})

const brandedSource = (name, version, body = "return 'https://example.test/audio.mp3';") =>
  `/*!\n * @name ${name}\n * @version ${version}\n */\n` + sourceCode(body)

test('only the newest usable version of the same brand is embedded', async t => {
  const f = await buildFixture(t, brandedSource('星海音乐源', '3.2.12'))
  await addBuildSource(f, 'z-new', brandedSource('星海音乐源', '3.2.15'))
  const result = await buildSource(f)
  assert.deepEqual(result.subs.map(s => s.key), ['z-new'])
})

test('a newest version that fails to initialize falls back to an older usable one', async t => {
  const f = await buildFixture(t, brandedSource('某某音源', '1.0.0'))
  await addBuildSource(f, 'z-new', `/*!\n * @name 某某音源\n * @version 2.0.0\n */\nthrow new Error('broken init')`)
  const result = await buildSource(f)
  assert.deepEqual(result.subs.map(s => s.key), ['fixture'])
})

test('a failed candidate cannot prevent a lower-ranked valid source from filling maxSources', async t => {
  const f = await buildFixture(t, "throw new Error('broken preferred source')")
  await addBuildSource(f, 'z-good', sourceCode("return 'https://example.test/good.mp3';"))
  f.config.embed.maxSources = 1
  const result = await buildSource(f)
  assert.equal(result.subs.length, 1)
  assert.equal(result.subs[0].key, 'z-good')
})

test('build excludes dynamic-code-only sources and validates the output with code generation disabled', async t => {
  const f = await buildFixture(t, "eval('globalThis');" + sourceCode("return 'https://example.test/dynamic.mp3';"))
  await addBuildSource(f, 'z-static', sourceCode("return 'https://example.test/good.mp3';"))
  const result = await buildSource(f)
  assert.deepEqual(result.subs.map(s => s.key), ['z-static'])
})

test('candidate and merged validation both request a code-generation-disabled runtime', async t => {
  const f = await buildFixture(t), options = []
  await buildSource({ ...f, load: async (script, config) => {
    options.push(config)
    return runtimeStub({ wy: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } })
  } })
  assert.equal(options.length, 3)
  assert.ok(options.every(option => option.allowCodeGeneration === false))
  assert.deepEqual(options.slice(1).map(option => option.audioProbe), [true, false])
})

test('unknown platforms and invalid quality declarations do not reach LX clients', () => {
  const sources = normalizeSources({ qs: { type: 'music', actions: ['musicUrl'], qualitys: ['flac'] },
    wy: { type: 'music', actions: ['musicUrl', 'search'], qualitys: ['192k', '320k'] } })
  assert.deepEqual(Object.keys(sources), ['wy'])
  assert.deepEqual(sources.wy.qualitys, ['320k'])
})

test('rendered comment metadata cannot terminate the script header', async t => {
  const f = await buildFixture(t)
  const tpl = await fs.readFile(f.templatePath, 'utf8')
  const result = renderSource(tpl, [{ key: 'test', name: 'test */\n throw 1', healthy: { wy: ['320k'] }, code: sourceCode("return 'x'") }],
    { name: 'injected */\n throw 1' })
  new vm.Script(result)
  assert.ok(result.includes('injected * /  throw 1'))
})

test('probes include native Kugou hash and separate Migu song/copyright IDs', () => {
  assert.equal(PROBES.kg[0].musicInfo.hash, PROBES.kg[0].musicInfo.songmid)
  assert.equal(PROBES.mg[0].musicInfo.songmid, '3790007')
  assert.equal(PROBES.mg[0].musicInfo.copyrightId, '60054701923')
  for (const probes of Object.values(normalizeProbes())) assert.ok(new Set(probes.map(p => p.musicInfo.singer)).size >= 2)
})

test('health uses verified HTTP status rather than the presence of any response', async () => {
  const rt = { sources: { wy: { qualitys: ['320k'] } }, callMusicUrl: async () => 'https://example.test/missing.mp3' }
  const result = await testOne(rt, { id: 'test', sha256: 'a'.repeat(64) }, 'wy', '320k', PROBES.wy[0],
    async () => ({ ok: false, connected: false, status: 404 }))
  assert.equal(result.l1, true)
  assert.equal(result.l2, false)
  assert.equal(result.l3, false)
})

test('health error details redact signed URLs', async () => {
  const rt = { sources: { wy: { qualitys: ['320k'] } }, callMusicUrl: async () => {
    throw new Error('failed https://example.test/audio?token=secret')
  } }
  const result = await testOne(rt, { id: 'test', sha256: 'a'.repeat(64) }, 'wy', '320k', PROBES.wy[0])
  assert.equal(result.detail.includes('secret'), false)
  assert.match(result.detail, /URL redacted/)
})

test('health reports cover all five platforms and all four qualities without publishing temporary playback URLs', async t => {
  const f = await buildFixture(t)
  const declared = Object.fromEntries(['wy', 'tx', 'kw', 'kg', 'mg'].map(p => [p,
    { type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac', 'flac24bit'] }]))
  const report = await runHealth({ statePath: f.statePath, reportPath: f.reportPath,
    markdownPath: path.join(f.dir, 'health.md'), cacheDir: f.cacheDir, config: {},
    load: async (script, options) => {
      assert.equal(options.allowCodeGeneration, false)
      return { error: null, sources: declared, dispose() {},
        callMusicUrl: async (platform, info, quality) => {
          if (platform === 'kg') assert.equal(info.hash, info.songmid)
          if (platform === 'mg') assert.ok(PROBES.mg.some(p => p.musicInfo.copyrightId === info.copyrightId))
          return `https://example.test/audio?token=private-${quality}`
        } }
    },
    verify: async () => ({ ok: true, connected: true, status: 206, magic: 'flac', bytes: 4096 }),
  })
  assert.equal(report.results.length, 40)
  assert.equal(report.schemaVersion, 3)
  assert.equal(report.policy.verifyTimeoutMs, playbackPolicy().verifyTimeoutMs)
  assert.equal(report.summary[0].l3Count, 5)
  assert.equal(report.runId, f.state.runId)
  assert.equal(JSON.stringify(report).includes('token=private'), false)
  assert.equal(healthMarkdown(report).includes('| mg |'), true)
  assert.equal(healthMarkdown(report).includes('320k (2/2)'), true)
})

test('health does not count playback handlers that only work with dynamic code execution', async t => {
  const f = await buildFixture(t, sourceCode("return eval(\"'https://example.test/dynamic.mp3'\");"))
  await assert.rejects(runHealth({ statePath: f.statePath, reportPath: f.reportPath,
    markdownPath: path.join(f.dir, 'health.md'), cacheDir: f.cacheDir, config: {},
    verify: async () => { throw new Error('A blocked handler must not reach audio verification') },
  }), error => {
    assert.ok(error instanceof AvailabilityError)
    assert.equal(error.stage, 'health')
    assert.match(error.message, /No healthy sources/)
    return true
  })
  const report = JSON.parse(await fs.readFile(f.reportPath, 'utf8'))
  const result = report.results.find(r => r.platform === 'wy' && r.quality === '320k')
  assert.equal(result.l1, false)
  assert.equal(result.l3, false)
  assert.match(result.detail, /Code generation from strings disallowed/)
})

test('CRLF and CR metadata parse without changing the original snapshot or consuming brand slots', async t => {
  const code = brandedSource('杰翔聚合音源', '2.3.0')
  for (const newline of ['\r\n', '\r']) {
    assert.equal(parseMeta(code.replace(/\n/g, newline)).name, '杰翔聚合音源')
    assert.equal(parseMeta(code.replace(/\n/g, newline)).version, '2.3.0')
  }
  const f = await buildFixture(t, code)
  const crlf = code.replace(/\n/g, '\r\n')
  await addBuildSource(f, 'alias', crlf)
  await addBuildSource(f, 'other', brandedSource('独立音源', '1.0.0'))
  f.config.embed.maxSources = 2
  const built = await buildSource(f)
  assert.equal(built.subs.length, 2)
  const brand = built.subs.filter(s => s.name === '杰翔聚合音源')
  assert.equal(brand.length, 1)
  assert.equal(brand[0].code, crlf)
  assert.equal(brand[0].sha256, sha256(crlf))
})

test('single-song, duplicate-song and unknown-probe reports cannot masquerade as multi-song checks', async t => {
  const f = await buildFixture(t)
  const single = structuredClone(f.report.probes)
  single.wy = single.wy.slice(0, 1)
  assert.throws(() => validateReport(f.state, { ...f.report, probes: single }), /2–5 distinct/)
  const duplicate = structuredClone(f.report.probes)
  duplicate.wy[1] = duplicate.wy[0]
  assert.throws(() => validateReport(f.state, { ...f.report, probes: duplicate }), /Duplicate/)
  assert.throws(() => validateReport(f.state, { ...f.report,
    results: f.report.results.map((r, i) => i ? r : { ...r, probeId: 'unknown' }) }), /Invalid/)
  assert.throws(() => validateReport(f.state, f.report, { policy: { ...playbackPolicy(), verifyTimeoutMs: 9000 } }), /policies differ/)
})

test('partial song coverage is visible instead of being presented as full coverage', async t => {
  const f = await buildFixture(t)
  const report = await runHealth({ ...f, markdownPath: path.join(f.dir, 'health.md'),
    load: async () => ({ ...runtimeStub({ wy: { qualitys: ['320k'] } }), callMusicUrl: async (platform, info) => {
      if (info.songmid !== PROBES.wy[0].musicInfo.songmid) throw new Error('Song not available')
      return 'https://example.test/audio.mp3'
    } }),
  })
  assert.equal(report.results.filter(r => r.l3).length, 1)
  assert.deepEqual(report.summary[0].platforms.wy.samples['320k'], { passed: 1, checked: 2 })
  assert.match(healthMarkdown(report), /320k \(1\/2\)/)
})

test('successful initialization with unplayable URLs cannot overwrite the last published artifact', async t => {
  const f = await buildFixture(t)
  await fs.writeFile(f.outputPath, 'previous good artifact')
  await fs.writeFile(path.join(f.dir, 'playback.md'), 'previous successful report')
  const brokenRequest = async url => ({ statusCode: 404, headers: { 'content-type': 'text/html' }, raw: Buffer.from('gone'), url })
  await assert.rejects(buildSource({ ...f,
    load: (script, options) => loadSource(script, { ...options, request: brokenRequest }),
  }), error => {
    assert.ok(error instanceof AvailabilityError)
    assert.equal(error.stage, 'build')
    assert.match(error.message, /Merged playback validation failed/)
    return true
  })
  assert.equal(await fs.readFile(f.outputPath, 'utf8'), 'previous good artifact')
  const report = JSON.parse(await fs.readFile(path.join(f.dir, 'playback.json'), 'utf8'))
  assert.equal(report.ok, false)
  assert.deepEqual(report.profiles.map(p => p.profile), ['bytes', 'head'])
  assert.ok(report.profiles.every(p => p.results.length === 2 && p.results.every(r => !r.l3)))
  assert.equal(report.failures.length, 2)
  const markdown = await fs.readFile(path.join(f.dir, 'playback.md'), 'utf8')
  assert.match(markdown, /验收结果：失败/)
  assert.match(markdown, /bytes \| wy \| 320k \| 0\/2/)
  assert.match(markdown, /head \| wy \| 320k \| 0\/2/)
  assert.match(markdown, /Playback HTTP 404/)
  assert.ok(!markdown.includes('previous successful report'))
})

test('mislabeled CDN audio passes both merged host modes with independent byte verification', async t => {
  const url = await server(t, (req, res) => {
    res.writeHead(req.method === 'HEAD' ? 200 : 206, { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' })
    res.end(mp3())
  })
  const f = await buildFixture(t, sourceCode(`return '${url}';`))
  const result = await buildSource({ ...f,
    load: (script, options) => loadSource(script, { ...options, allowPrivateNetwork: true }),
    verify: (url, options) => verifyAudioUrl(url, { ...options, allowPrivateNetwork: true }),
  })
  assert.equal(result.validation.ok, true)
  assert.ok(result.validation.profiles.every(p => p.results.length === 2 && p.results.every(r => r.l3)))
})

test('HEAD acceptance of mislabeled MIME still cannot publish a nonaudio body', async t => {
  const url = await server(t, (req, res) => {
    res.writeHead(req.method === 'HEAD' ? 200 : 206, { 'Content-Type': 'application/x-www-form-urlencoded' })
    res.end(req.url === '/audio' ? mp3() : Buffer.from('{"error":"expired"}'))
  })
  const f = await buildFixture(t, sourceCode(`return lx.utils.audioProbe ? '${url}/audio' : '${url}/error';`))
  await fs.writeFile(f.outputPath, 'previous good artifact')
  await assert.rejects(buildSource({ ...f,
    load: (script, options) => loadSource(script, { ...options, allowPrivateNetwork: true }),
    verify: (url, options) => verifyAudioUrl(url, { ...options, allowPrivateNetwork: true }),
  }), /Merged playback validation failed \(head wy\/320k\)/)
  assert.equal(await fs.readFile(f.outputPath, 'utf8'), 'previous good artifact')
  const report = JSON.parse(await fs.readFile(path.join(f.dir, 'playback.json'), 'utf8'))
  assert.equal(report.ok, false)
  assert.ok(report.profiles.find(p => p.profile === 'bytes').results.every(r => r.l3))
  assert.ok(report.profiles.find(p => p.profile === 'head').results.every(r => r.l1 && r.l2 && !r.l3))
  assert.equal(JSON.stringify(report).includes(url), false)
})

test('merged initialization failures are saved and do not skip the other host mode', async t => {
  const f = await buildFixture(t)
  await fs.writeFile(f.outputPath, 'previous good artifact')
  await assert.rejects(buildSource({ ...f, load: (script, options) => {
    if (options.audioProbe === true) return { error: 'unavailable https://example.test/?token=secret', sources: {}, dispose() {} }
    return runtimeStub({ wy: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } })
  } }), error => {
    assert.ok(!(error instanceof AvailabilityError))
    assert.match(error.message, /Merged bytes initialization failed/)
    return true
  })
  assert.equal(await fs.readFile(f.outputPath, 'utf8'), 'previous good artifact')
  const report = JSON.parse(await fs.readFile(path.join(f.dir, 'playback.json'), 'utf8'))
  assert.equal(report.ok, false)
  assert.match(report.profiles[0].error, /URL redacted/)
  assert.ok(report.profiles[1].results.every(r => r.l3))
  assert.equal(JSON.stringify(report).includes('secret'), false)
})

test('corrupted snapshots stay fatal in health and build even when another source is usable', async t => {
  for (const stage of ['health', 'build']) {
    const f = await buildFixture(t)
    await addBuildSource(f, 'z-good', sourceCode("return 'https://example.test/other.mp3';"))
    await fs.writeFile(path.join(f.cacheDir, `${f.state.sources.fixture.sha256}.js`), 'changed code')
    await fs.writeFile(f.outputPath, 'previous good artifact')
    const options = { ...f, markdownPath: path.join(f.dir, 'health.md'),
      load: async () => runtimeStub({ wy: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } }) }
    await assert.rejects(stage === 'health' ? runHealth(options) : buildSource(options), error => {
      assert.ok(!(error instanceof AvailabilityError))
      assert.match(error.message, /SHA256 mismatch/)
      return true
    })
    assert.equal(await fs.readFile(f.outputPath, 'utf8'), 'previous good artifact')
  }
})

test('merged HEAD validation falls back after a network error with an empty message', async t => {
  const f = await buildFixture(t, sourceCode("return 'https://example.test/unreachable.mp3';"))
  await addBuildSource(f, 'z-fallback', sourceCode("return 'https://example.test/good.mp3';"))
  const headRequests = []
  const request = async (url, options) => {
    if (options.method === 'HEAD') {
      headRequests.push(url)
      if (url.includes('unreachable')) {
        throw Object.assign(new AggregateError([new Error('connect ETIMEDOUT')]), { code: 'ETIMEDOUT' })
      }
    }
    return fixtureRequest(url)
  }
  const result = await buildSource({ ...f,
    load: (script, options) => loadSource(script, { ...options, request }),
  })
  assert.ok(headRequests.includes('https://example.test/unreachable.mp3'))
  assert.ok(headRequests.includes('https://example.test/good.mp3'))
  assert.deepEqual(result.validation.profiles.map(p => p.profile), ['bytes', 'head'])
  assert.ok(result.validation.profiles.every(p => p.results.length === 2 && p.results.every(r => r.l3)))
})

test('published validation reports cover every advertised quality and both host modes without playback URLs', async t => {
  const f = await buildFixture(t)
  const result = await buildSource(f)
  assert.deepEqual(result.validation.profiles.map(p => p.profile), ['bytes', 'head'])
  for (const profile of result.validation.profiles) {
    assert.equal(profile.results.length, 2)
    assert.ok(profile.results.every(r => r.l3))
  }
  assert.equal(result.validation.sha256, sha256(result.output))
  assert.equal(JSON.stringify(result.validation).includes('https://example.test'), false)
  assert.match(await fs.readFile(path.join(f.dir, 'playback.md'), 'utf8'), /bytes \| wy \| 320k \| 2\/2/)
})

test('health deduplicates identical snapshots by SHA256 while producing full per-source matrices', async t => {
  const f = await buildFixture(t)
  const code = await readSnapshot(f.state.sources.fixture, { cacheDir: f.cacheDir })
  await addBuildSource(f, 'alias', code)
  let sourceLoads = 0
  const declared = { wy: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } }
  const report = await runHealth({ statePath: f.statePath, reportPath: f.reportPath,
    markdownPath: path.join(f.dir, 'health.md'), cacheDir: f.cacheDir, config: {},
    load: async script => {
      if (script === code) sourceLoads++
      return runtimeStub(declared)
    },
    verify: successfulProbe,
  })
  assert.equal(sourceLoads, 1)
  assert.equal(report.results.length, 80)
  assert.deepEqual(Object.keys(report.declarations).sort(), ['alias', 'fixture'])
  validateReport(f.state, report, { now: Date.now() })
})

test('source selection preserves rare platform/quality coverage and redundancy under maxSources limits', () => {
  const make = (key, healthy, bytes = 1000) => ({ key, bytes, healthy, reliability: {} })
  const preferred = [
    make('a-common', { wy: ['320k'], kw: ['320k'], kg: ['320k'] }),
    make('b-common', { wy: ['320k'], kw: ['320k'], kg: ['320k'] }),
    make('c-common', { wy: ['320k'], kw: ['320k'], kg: ['320k'] }),
    make('d-rare-tx', { tx: ['flac24bit'] }),
  ]
  const picked = selectSources(preferred, { maxSources: 3, maxEmbedBytes: 10000 })
  assert.deepEqual(picked.map(s => s.key), ['a-common', 'b-common', 'd-rare-tx'])
})

test('brandKey normalizes parenthesized edition/fix suffixes without colliding distinct brands', () => {
  assert.equal(brandKey('1010🎵音源（手机版）'), brandKey('1010🎵音源'))
  assert.equal(brandKey('安妮独家音源 v5'), brandKey('安妮独家音源 v7 洛雪版（QQ 修复）'))
  assert.equal(brandKey('👖裤佬SVIP音源(二改整合版)'), brandKey('👖裤佬SVIP音源'))
  assert.equal(brandKey('全豆要[聚合音源]'), brandKey('全豆要'))
  assert.equal(brandKey('屿溪-终章（修复版）'), brandKey('屿溪-终章'))
  assert.notEqual(brandKey('星海音乐源'), brandKey('星澜聚合音源 (StellarWave)'))
  assert.notEqual(brandKey('星澜聚合音源 (StellarWave)'), brandKey('新星澜音乐源'))
})
