import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { AvailabilityError, upstreamUnavailable } from '../scripts/availability.mjs'
import { runFetch, discoverPaths } from '../scripts/fetch-upstream.mjs'
import { tempDir, sourceCode } from './helpers.mjs'

test('known upstream HTTP and network outages are distinguished from program, policy and disk errors', () => {
  for (const message of ['Download HTTP 403', 'HTTP 404', 'Download HTTP 408', 'Download HTTP 410',
    'HTTP 425', 'HTTP 429', 'Download HTTP 502', 'HTTP deadline exceeded', 'HTTP body interrupted']) {
    assert.equal(upstreamUnavailable(new Error(message)), true, message)
  }
  for (const code of ['ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'CERT_HAS_EXPIRED']) {
    assert.equal(upstreamUnavailable(Object.assign(new Error(''), { code })), true, code)
  }
  assert.equal(upstreamUnavailable(new DOMException('cancelled', 'AbortError')), true)
  for (const error of [new SyntaxError('Unexpected token'), new TypeError('bad config'),
    new Error('Invalid commit'), new Error('Incomplete Git tree'), new Error('Private or reserved network addresses are blocked'),
    new Error('HTTP response exceeds 64 bytes'), new Error('Download HTTP 401'), new Error('Download HTTP 400'),
    Object.assign(new Error('disk error'), { code: 'EACCES' }), Object.assign(new Error('missing file'), { code: 'ENOENT' })]) {
    assert.equal(upstreamUnavailable(error), false, error.message)
  }
  const network = Object.assign(new Error(''), { code: 'ETIMEDOUT' })
  assert.equal(upstreamUnavailable(new AggregateError([network, new Error('HTTP 503')])), true)
  assert.equal(upstreamUnavailable(new AggregateError([network, new SyntaxError('invalid response')])), false)
  assert.equal(upstreamUnavailable(new AggregateError([])), false)
})

test('fetch outages are typed, while mixed discovery errors and malformed responses stay fatal', async t => {
  const dir = await tempDir(t), statePath = path.join(dir, 'state.json')
  const previous = '{"sources":{"keep":{"sha256":"old"}}}\n'
  await fs.writeFile(statePath, previous)
  const options = { statePath, upstreams: { fixture: { repo: 'owner/repo', branch: 'main' } } }
  await assert.rejects(runFetch({ ...options, download: async () => { throw new Error('Download HTTP 503') } }), error => {
    assert.ok(error instanceof AvailabilityError)
    assert.equal(error.stage, 'fetch')
    return true
  })
  await assert.rejects(runFetch({ ...options, download: async () => '<html>bad API response</html>' }), error => {
    assert.ok(!(error instanceof AvailabilityError))
    return true
  })
  await assert.rejects(runFetch({ ...options, upstreams: { ...options.upstreams, bad: { repo: 'bad/repo', branch: 'main' } },
    download: async url => {
      if (url.includes('/bad/repo/')) return 'not JSON'
      throw new Error('Download HTTP 503')
    } }), error => {
    assert.ok(!(error instanceof AvailabilityError))
    assert.match(error.message, /fixture:/)
    assert.match(error.message, /bad:/)
    return true
  })
  assert.equal(await fs.readFile(statePath, 'utf8'), previous)
})

test('snapshot persistence errors cannot be classified as upstream outages', async t => {
  const dir = await tempDir(t), cacheDir = path.join(dir, 'not-a-directory')
  await fs.writeFile(cacheDir, 'disk fixture')
  await assert.rejects(runFetch({ statePath: path.join(dir, 'state.json'), cacheDir,
    upstreams: { fixture: { repo: 'owner/repo', branch: 'main' } }, download: async url => {
      if (url.includes('/commits/')) return JSON.stringify({ sha: 'a'.repeat(40) })
      if (url.includes('/git/trees/')) return JSON.stringify({ tree: [{ type: 'blob', path: 'latest.js' }] })
      return sourceCode("return 'https://example.test/audio.mp3';")
    } }), error => {
    assert.ok(!(error instanceof AvailabilityError))
    return true
  })
})

test('explicit discovery rules select exact paths, honor include/exclude, and enforce bounds', () => {
  const tree = [
    'xinghai/latest.js', 'site/src/xinghai/latest.js', 'archive/ikun/latest.js',
    'lumen.js', 'lumen.mf.js', 'plugins/lx.plugin.js', 'baka-plugins/other.js',
  ]
  assert.deepEqual(discoverPaths(tree, { repo: 'r/a', include: [/^[^/]+\/latest\.js$/], exclude: [/^archive\//] }),
    ['xinghai/latest.js'])
  assert.deepEqual(discoverPaths(tree, { repo: 'r/b', paths: ['lumen.js', 'plugins/lx.plugin.js'] }),
    ['lumen.js', 'plugins/lx.plugin.js'])
  assert.throws(() => discoverPaths(tree, { repo: 'r/b', paths: ['missing.js'] }), /Missing configured scripts/)
  assert.throws(() => discoverPaths(tree, { repo: 'r/c', include: [/^none\/.*\.js$/] }), /No scripts matched/)
  const many = Array.from({ length: 45 }, (_, i) => `s${i}.js`)
  assert.throws(() => discoverPaths(many, { repo: 'r/d' }), /Too many scripts/)
  assert.equal(discoverPaths(many, { repo: 'r/d', maxScripts: 50 }).length, 45)
})

test('optional upstream outages record warnings without blocking required upstreams, while program errors stay fatal', async t => {
  const dir = await tempDir(t), statePath = path.join(dir, 'state.json'), cacheDir = path.join(dir, 'cache')
  const commit = 'a'.repeat(40)
  const upstreams = {
    core: { repo: 'core/repo', branch: 'main' },
    gone: { repo: 'gone/repo', branch: 'main', optional: true },
  }
  const state = await runFetch({ statePath, cacheDir, upstreams, githubToken: '', download: async url => {
    if (url.includes('/gone/repo/')) throw new Error('Download HTTP 404')
    if (url.includes('/commits/')) return JSON.stringify({ sha: commit })
    if (url.includes('/git/trees/')) return JSON.stringify({ tree: [{ type: 'blob', path: 'latest.js' }] })
    return sourceCode("return 'https://example.test/audio.mp3';")
  } })
  assert.deepEqual(Object.keys(state.sources), ['core:latest.js'])
  assert.equal(state.warnings.length, 1)
  assert.equal(state.warnings[0].upstream, 'gone')
  assert.match(state.warnings[0].message, /404/)

  await assert.rejects(runFetch({ statePath, cacheDir, upstreams, githubToken: '', download: async url => {
    if (url.includes('/gone/repo/')) return 'not-json'
    if (url.includes('/commits/')) return JSON.stringify({ sha: commit })
    if (url.includes('/git/trees/')) return JSON.stringify({ tree: [{ type: 'blob', path: 'latest.js' }] })
    return sourceCode("return 'https://example.test/audio.mp3';")
  } }), error => !(error instanceof AvailabilityError))

  await assert.rejects(runFetch({ statePath, cacheDir, upstreams: { gone: upstreams.gone }, githubToken: '',
    download: async () => { throw new Error('Download HTTP 404') } }), error => error instanceof AvailabilityError)
})

test('transient per-file 503 errors retry with bounded backoff while 404 fails immediately', async t => {
  const dir = await tempDir(t), statePath = path.join(dir, 'state.json'), cacheDir = path.join(dir, 'cache')
  const commit = 'a'.repeat(40), waits = []
  let rawAttempts = 0, goneAttempts = 0
  const state = await runFetch({
    statePath, cacheDir, githubToken: '', retryDelays: [10, 20], wait: async ms => { waits.push(ms) },
    upstreams: {
      flaky: { repo: 'flaky/repo', branch: 'main' },
      gone: { repo: 'gone/repo', branch: 'main', optional: true },
    },
    download: async url => {
      if (url.includes('/gone/repo/')) { goneAttempts++; throw new Error('Download HTTP 404') }
      if (url.includes('/commits/')) return JSON.stringify({ sha: commit })
      if (url.includes('/git/trees/')) return JSON.stringify({ tree: [{ type: 'blob', path: 'latest.js' }] })
      rawAttempts++
      if (rawAttempts < 3) throw new Error('Download HTTP 503')
      return sourceCode("return 'https://example.test/audio.mp3';")
    },
  })
  assert.equal(rawAttempts, 3)
  assert.equal(goneAttempts, 1)
  assert.deepEqual(waits, [10, 20])
  assert.deepEqual(Object.keys(state.sources), ['flaky:latest.js'])
  assert.equal(state.warnings.length, 1)
})
