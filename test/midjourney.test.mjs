import assert from 'node:assert/strict'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildImageSubmission, queryMediaTask, submitAndPollImage } from '../src/brioi-client.mjs'
import { createBrioiMediaServer } from '../src/server.mjs'
import { getBundledCatalog, resetCatalogCache } from '../src/catalog.mjs'

const imagine = getBundledCatalog().models.find(m => m.id === 'mj_imagine')
const imageUrl = 'https://vip.brioi.com/mj/image/b_123'
const customId = 'MJ::JOB::upsample::2::opaque-id'
const grid = { id: 'b_123', status: 'SUCCESS', imageUrl, buttons: [
  { label: 'U2', customId }, { label: 'U3', customId: 'MJ::JOB::variation::3::wrong' },
] }
const prices = { models: ['mj_imagine', 'mj_upscale'].map((id, i) => ({
  id, category: 'image', billing: 'per_call', perCallCny: i ? 0.195 : 0.39, supportedProtocols: ['openai'],
})) }

test('Imagine preserves explicit flags, handles the V9 alias, prepends references and never adds /v1', () => {
  const build = prompt => buildImageSubmission(imagine, { prompt, model: 'MJ-v9', aspect_ratio: '3:2' },
    { baseUrl: 'https://example.org', refUrls: ['https://example.org/a.jpg'] })
  assert.equal(build('sea').url, 'https://example.org/mj/submit/imagine')
  assert.deepEqual(build('sea').body, { botType: 'MID_JOURNEY', prompt: 'https://example.org/a.jpg sea --ar 3:2 --v 9' })
  for (const prompt of ['sea --ar 4:5 --niji 8', 'sea --aspect 1:1 --version 7']) {
    assert.equal(build(prompt).body.prompt, 'https://example.org/a.jpg ' + prompt)
  }
  assert.equal(buildImageSubmission(imagine, { prompt: 'sea' }).body.prompt, 'sea')
})

test('accept only native receipts and preserve the task through queue, failure and incomplete delivery', async () => {
  const opts = payload => ({ apiKey: 'fixture', fetchImpl: async () => Response.json(payload) })
  for (const code of [1, '21', 22]) {
    const res = await submitAndPollImage(imagine, { prompt: 'sea' }, opts({ code, result: '1798000000000001' }))
    assert.equal(res.status, 'pending')
    assert.equal(res.taskId, 'mj:1798000000000001')
  }
  const failure = await submitAndPollImage(imagine, { prompt: 'sea' }, opts({ code: 23, result: 'unused', description: 'Queue full' }))
  assert.equal(failure.status, 'failed')
  assert.equal(failure.taskId, null)
  assert.match(failure.error, /Queue full/)
  await assert.rejects(submitAndPollImage(imagine, { prompt: 'sea' }, opts({ code: 1 })), /task ID/)
  await assert.rejects(queryMediaTask('mj:../escape', opts(grid)), /task ID/)
  await assert.rejects(queryMediaTask('mj:other', opts(grid)), /Mismatched/)
  for (const status of ['', 'NOT_START', 'SUBMITTED', 'IN_PROGRESS']) {
    const res = await queryMediaTask('mj:ref', opts({ status, progress: '25%', imageUrl }))
    assert.equal(res.status, 'pending')
    assert.equal(res.progress, '25%')
    assert.equal(res.items.length, 0)
  }
  for (const status of ['CANCEL', 'FAILURE']) {
    const res = await queryMediaTask('mj:ref', opts({ status, failReason: 'failed sk-secret012345' }))
    assert.equal(res.status, 'failed')
    assert.equal(res.taskId, 'mj:ref')
    assert.equal(res.error, 'failed sk-***')
  }
  assert.equal((await queryMediaTask('mj:ref', opts({ status: 'MODAL' }))).status, 'action_required')
  assert.equal((await queryMediaTask('mj:ref', opts({ status: 'SUCCESS' }))).status, 'delivery_failed')
  await assert.rejects(queryMediaTask('mj:ref', opts({ code: 4, description: 'task_no_found' })), /task_no_found/)
})

async function connect(t) {
  resetCatalogCache()
  const posts = []
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/media-catalog.json')) return Response.json({ revision: 4, models: [{ id: 'gpt-image-2', kind: 'image' }] })
    if (url.endsWith('/pricing/data.json')) return Response.json(prices)
    if (url.endsWith('/v1/models')) return Response.json({ data: prices.models })
    assert.equal(init.headers.Authorization, 'Bearer fixture')
    if (url.endsWith('/mj/task/b_123/fetch')) return Response.json(grid)
    if (url.endsWith('/mj/task/pending/fetch')) return Response.json({ status: 'IN_PROGRESS', progress: '20%' })
    assert.equal(init.method, 'POST')
    posts.push([new URL(url).pathname, JSON.parse(init.body)])
    return Response.json({ code: 1, result: posts.length === 1 ? 'b_123' : 'child' })
  }
  const server = createBrioiMediaServer({ apiKey: 'fixture', fetchImpl })
  const client = new Client({ name: 'fixture', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  t.after(async () => { await client.close(); await server.close() })
  return { posts, call: (name, args) => client.callTool({ name, arguments: args }) }
}

test('local tools use native tasks with a stale site catalog and never submit unsupported actions', async t => {
  const { posts, call } = await connect(t)
  assert.match((await call('brioi_list_media_models', { kind: 'image' })).content[0].text, /mj_imagine/)
  const run = args => call('brioi_generate_image', args)
  const accepted = await run({ model: 'mj-v9', prompt: 'sea', source_urls: ['https://example.org/a.png'] })
  assert.match(accepted.content[0].text, /mj:b_123/)
  const queued = await call('brioi_get_media_task', { task_id: 'mj:pending' })
  assert.match(queued.content[0].text, /20%[^%]/)
  const upscale = { model: 'mj_upscale', parent_task_id: 'mj:b_123', button: 'U2' }
  for (const args of [
    { model: 'mj', prompt: 'sea', button: 'U1' }, { model: 'mj_unsupported', prompt: 'sea' },
    { ...upscale, button: 'U3' }, { ...upscale, variants: 2 }, { ...upscale, parent_task_id: 'mj:pending' },
  ]) assert.ok((await run(args)).isError)
  assert.match((await run(upscale)).content[0].text, /mj:child/)
  assert.deepEqual(posts, [
    ['/mj/submit/imagine', { botType: 'MID_JOURNEY', prompt: 'https://example.org/a.png sea --v 9' }],
    ['/mj/submit/action', { taskId: 'b_123', customId, enableRemix: false }],
  ])
})
