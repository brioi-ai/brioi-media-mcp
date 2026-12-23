import assert from 'node:assert/strict'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createBrioiMediaServer } from '../src/server.mjs'
import { getBundledCatalog } from '../src/catalog.mjs'

test('legacy tool checks all prompts and references before upload and allows 50 HappyWan images', async t => {
  const posts = []
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/v1/models')) return Response.json({ data: getBundledCatalog().models })
    if (url.endsWith('/media-catalog.json')) return Response.json({ revision: 3, models: [{ id: 'happywan', kind: 'video' }] })
    if (url.endsWith('/pricing/data.json')) return Response.json({ models: [] })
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
