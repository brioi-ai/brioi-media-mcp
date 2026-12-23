import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createBrioiMediaServer } from '../src/server.mjs'
import { estimateVideoCny, getBundledCatalog, resetCatalogCache } from '../src/catalog.mjs'

async function connect(t, prices = [], extraModels = []) {
  resetCatalogCache()
  const posts = []
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/v1/models')) return Response.json({ data: [...getBundledCatalog().models, ...extraModels] })
    if (url.endsWith('/media-catalog.json')) return Response.json({ revision: 3, models: [{ id: 'happywan', kind: 'video' }, ...extraModels] })
    if (url.endsWith('/pricing/data.json')) return Response.json({ models: prices })
    posts.push(JSON.parse(init.body))
    return Response.json({ id: 'fixture', status: 'queued' })
  }
  const server = createBrioiMediaServer({ apiKey: 'fixture', fetchImpl })
  const client = new Client({ name: 'fixture', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  t.after(async () => { await client.close(); await server.close() })
  const call = (kind, args) => client.callTool({ name: 'brioi_generate_' + kind, arguments: args })
  return { posts, call }
}

test('legacy tool checks all prompts and references before upload and allows 50 HappyWan images', async t => {
  const { posts, call } = await connect(t)
  const prompt = '🌊'.repeat(20000)
  const args = { model: 'happywan', prompt, reference_files: Array(50).fill('https://example.org/ref.jpg') }
  const batch = await call('image', { model: 'seedream-5.0-pro', prompts: ['valid', 'a'] })
  assert.match(batch.content[0].text, /3–2000/)
  const mixed = await call('image', { model: 'nano-banana-2', prompt: 'ok', source_paths: ['/missing.jpg'], source_urls: args.reference_files.slice(0, 5) })
  assert.match(mixed.content[0].text, /at most 5/)
  assert.match((await call('video', { ...args, prompt: prompt + 'a' })).content[0].text, /20001/)
  assert.match((await call('video', { ...args, reference_files: Array(11).fill('/missing.mp4') })).content[0].text, /at most 10/)
  assert.equal(posts.length, 0)
  const ok = await call('video', args)
  assert.ok(!ok.isError, ok.content[0].text)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].ref.length, 50)
  assert.equal(posts[0].prompt, prompt)
})

test('legacy reference prices require a matching resolution and input duration', () => {
  const model = { id: 'happywan-prime', perSecondCny: { '720p': 1 }, referenceVideoPerSecondCny: { '720p': 0.3 } }
  assert.equal(estimateVideoCny(model, { resolution: '720p', duration: 5 }), 5)
  assert.equal(estimateVideoCny(model, { resolution: '720p', hasRefVideo: true }), null)
  assert.equal(estimateVideoCny(model, { resolution: '720p', referenceVideoSeconds: 2.5 }), 5.75)
  assert.equal(estimateVideoCny(model, { resolution: '1080p', referenceVideoSeconds: 10 }), null)
})

test('legacy video quotes bill total input seconds in the confirmation and submission', async t => {
  const { posts, call } = await connect(t, [
    { id: 'happywan', perSecondCny: { '720p': 0.294 }, referenceVideoPerSecondCny: { '720p': 0.294 } },
    { id: 'happywan-prime', perSecondCny: { '720p': 0.508846 }, referenceVideoPerSecondCny: { '720p': 0.305308 } },
    { id: 'pixverse-v7', perSecondCny: { '720p': 0.2816 } },
  ])
  for (const [model, expected] of [['happywan', '¥6.17'], ['happywan-prime', '¥8.65'], ['pixverse-v7', '¥5.91']]) {
    const args = { model, prompt: 'test', duration: 11, reference_files: ['https://example.org/a.mp4?test=1'] }
    const before = posts.length
    for (const reference_video_seconds of [undefined, 46]) {
      const err = await call('video', { ...args, reference_video_seconds, confirm_high_cost: true })
      assert.ok(err.isError)
      assert.match(err.content[0].text, /reference_video_seconds/)
    }
    const quote = { ...args, reference_video_seconds: 10 }
    const guard = await call('video', quote)
    assert.ok(guard.isError)
    assert.ok(guard.content[0].text.includes(expected), guard.content[0].text)
    assert.equal(posts.length, before)
    const result = await call('video', { ...quote, confirm_high_cost: true })
    assert.ok(!result.isError, result.content[0].text)
    assert.ok(result.content[0].text.includes(expected))
    assert.equal(posts.length, before + 1)
    assert.equal(posts.at(-1).duration, 11)
    assert.equal(posts.at(-1).reference_video_seconds, undefined)
  }
})

test('legacy HappyWan rejects impossible reference totals before local file access', async t => {
  const { posts, call } = await connect(t)
  for (const model of ['happywan', 'happywan-prime']) {
    const args = { model, prompt: 'ok', reference_files: ['/missing.mp4', 'https://example.org/clip.mov'] }
    for (const reference_video_seconds of [1, 3.99]) {
      const err = await call('video', { ...args, reference_video_seconds, confirm_high_cost: true })
      assert.ok(err.isError)
      assert.match(err.content[0].text, /reference_video_seconds.*4/)
    }
    const valid = await call('video', { ...args, reference_video_seconds: 4, duration: 11 })
    assert.match(valid.content[0].text, /confirm_high_cost/)
  }
  assert.equal(posts.length, 0)
})

test('legacy frame checks run before local reads and before submission', async t => {
  const { posts, call } = await connect(t)
  const first_frame = 'https://example.org/start.jpg'
  const last_frame = 'https://example.org/end.jpg'
  for (const model of ['seedance-2-5', 'seedance-2-5-flash', 'gemini-omni-1.2-flash']) {
    const run = opts => call('video', { model, prompt: 'test', ...opts })
    const before = posts.length
    assert.match((await run({ first_frame, reference_files: ['/missing.mp4'] })).content[0].text, /cannot mix/)
    assert.match((await run({ last_frame })).content[0].text, /first_frame/)
    assert.equal(posts.length, before)
    const ok = await run({ first_frame, last_frame })
    assert.ok(!ok.isError, ok.content[0].text)
    assert.equal(posts.length, before + 1)
  }
})

test('legacy catalog additions enforce MiniMax H3 frame exclusivity while preserving a lone last frame', async t => {
  const model = 'minimax-h3'
  const { posts, call } = await connect(t, [], [{ id: model, kind: 'video', protocol: 'video_v1_ref' }])
  const args = { model, prompt: 'ok', last_frame: 'https://example.org/end.jpg' }
  const mixed = await call('video', { ...args, reference_files: ['https://example.org/ref.wav'] })
  assert.ok(mixed.isError)
  assert.match(mixed.content[0].text, /cannot mix/)
  assert.equal(posts.length, 0)
  const result = await call('video', args)
  assert.ok(!result.isError, result.content[0].text)
  assert.equal(posts[0].ref[0].role, 'last_frame')
})

test('local video bytes cannot bypass the reference quote under an image extension', async t => {
  const { posts, call } = await connect(t)
  const dir = await mkdtemp(join(tmpdir(), 'mcp-ref-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'clip.jpg')
  await writeFile(file, Buffer.from('000000186674797069736f6d', 'hex'))
  const error = await call('video', { model: 'pixverse-v7', prompt: 'ok', reference_files: [file], confirm_high_cost: true })
  assert.ok(error.isError)
  assert.match(error.content[0].text, /不支持的媒体文件类型/)
  assert.equal(posts.length, 0)
})
