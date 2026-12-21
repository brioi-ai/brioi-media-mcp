import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import {
  buildImageSubmission,
  buildMediaViewUrl,
  buildVideoSubmission,
  downloadMediaUrl,
  encodeTaskId,
  extractGeminiImages,
  getSyncImageTimeoutMs,
  parseTaskId,
  sanitizeErrorText,
} from '../src/brioi-client.mjs'
import {
  checkHighCostGuardrail,
  estimateVideoCny,
  formatPricingHint,
  getBundledCatalog,
  resolveModelSpec,
} from '../src/catalog.mjs'
import {
  buildLocalImageMarkdown,
  detectMimeFromBuffer,
  resolveSavedMediaPath,
} from '../src/media-store.mjs'

// Minimal valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
)
// Minimal MP4 ftyp header
const TINY_MP4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex')

test('catalog alias resolution & dynamic pass-through', () => {
  const catalog = getBundledCatalog()
  assert.equal(resolveModelSpec(catalog, '香蕉', 'image')?.id, 'nano-banana-3')
  assert.equal(resolveModelSpec(catalog, '即梦', 'image')?.id, 'seedream-5.5')
  assert.equal(resolveModelSpec(catalog, 'gpt画图', 'image')?.id, 'gpt-image-2')
  assert.equal(resolveModelSpec(catalog, 'muse', 'image')?.id, 'muse-image-2.0')
  assert.equal(resolveModelSpec(catalog, '可灵', 'video')?.id, 'kling-4.5-preview')
  assert.equal(resolveModelSpec(catalog, '即梦视频', 'video')?.id, 'seedance-2-5-flash')
  assert.equal(resolveModelSpec(catalog, 'muse视频', 'video')?.id, 'muse-video-2.0')
  assert.equal(resolveModelSpec(catalog, '即梦2.6', 'video')?.id, 'doubao-seedance-2-6-261215')
  assert.equal(resolveModelSpec(catalog, 'seedance-2-6-flash', 'video')?.id, 'doubao-seedance-2-6-flash-261215')

  assert.equal(
    formatPricingHint({ billing: 'per_second', perSecondCny: { '*': 0.064 } }),
    '¥0.064/s',
  )
  assert.equal(
    formatPricingHint({
      billing: 'per_call',
      perCallTiersCny: [{ label: '1K（默认）', priceCny: 0.11 }, { label: '4K', priceCny: 0.38 }],
    }),
    '1K: ¥0.11/张, 4K: ¥0.38/张',
  )
  assert.equal(
    formatPricingHint({ billing: 'capped_image_tokens', displayZh: '¥0.09–¥0.15/单张' }),
    '¥0.09–¥0.15/单张',
  )

  const avail = new Set(['brand-new-model-x'])
  assert.equal(resolveModelSpec(catalog, 'brand-new-model-x', 'image', avail)?.id, 'brand-new-model-x')
  assert.equal(resolveModelSpec(catalog, 'nonexistent-model', 'image', avail), null)
})

test('high-cost wallet guardrails protect against accidental 8K images and 4K/long videos', () => {
  const catalog = getBundledCatalog()
  const nb3 = resolveModelSpec(catalog, 'nano-banana-3', 'image')
  assert.ok(checkHighCostGuardrail(nb3, { size: '8K' }))
  assert.equal(checkHighCostGuardrail(nb3, { size: '8K', confirm_high_cost: true }), null)
  assert.equal(checkHighCostGuardrail(nb3, { size: '2K' }), null)

  const sd25 = resolveModelSpec(catalog, 'seedance-2-5', 'video')
  assert.ok(checkHighCostGuardrail(sd25, { resolution: '4k', duration: 5 }))
  assert.ok(checkHighCostGuardrail(sd25, { resolution: '720p', duration: 15 }))
  assert.equal(checkHighCostGuardrail(sd25, { resolution: '720p', duration: 5 }), null)
  assert.equal(checkHighCostGuardrail(sd25, { resolution: '4k', duration: 15, confirm_high_cost: true }), null)

  assert.equal(
    estimateVideoCny({ perSecond: { '480p': 0.2, '720p': 0.5 } }, { resolution: '720p', duration: 5 }),
    2.5,
  )
})

test('image protocol payload builders follow Brioi API specs', () => {
  const catalog = getBundledCatalog()

  const nb3 = resolveModelSpec(catalog, 'nano-banana-3', 'image')
  const nb3Sub = buildImageSubmission(nb3, { prompt: 'draw a cat', size: '2K', aspect_ratio: '16:9' }, {
    inlineRefs: [{ mimeType: 'image/png', base64: 'AAAA' }],
    baseUrl: 'https://vip.brioi.com',
  })
  assert.equal(nb3Sub.mode, 'gemini_sync')
  assert.equal(nb3Sub.url, 'https://vip.brioi.com/v1beta/models/nano-banana-3:generateContent')
  assert.equal(nb3Sub.body.generationConfig.imageConfig.imageSize, '2K')
  assert.equal(nb3Sub.body.contents[0].parts[1].inlineData.data, 'AAAA')

  const gpt2 = resolveModelSpec(catalog, 'gpt-image-2', 'image')
  const gptGen = buildImageSubmission(gpt2, { prompt: 'a mug' }, { baseUrl: 'https://vip.brioi.com' })
  assert.equal(gptGen.url, 'https://vip.brioi.com/v1/images/async/generations')
  assert.equal(gptGen.taskPrefix, 'img_gen')

  const gptEdit = buildImageSubmission(gpt2, { prompt: 'turn mug red' }, {
    refUrls: ['https://media.brioi.com/a.png'],
    baseUrl: 'https://vip.brioi.com',
  })
  assert.equal(gptEdit.url, 'https://vip.brioi.com/v1/images/async/edits')
  assert.equal(gptEdit.taskPrefix, 'img_edit')
  assert.deepEqual(gptEdit.body.images, ['https://media.brioi.com/a.png'])

  const seedream = resolveModelSpec(catalog, 'seedream-5.5', 'image')
  const sd1k = buildImageSubmission(seedream, { prompt: 'logo', size: '1K', aspect_ratio: '16:9' }, { baseUrl: 'https://vip.brioi.com' })
  assert.equal(sd1k.body.size, '1376x768')
  assert.equal(sd1k.body.aspect_ratio, undefined)
  const sd45 = buildImageSubmission(seedream, { prompt: 'poster', aspect_ratio: '4:5' }, { baseUrl: 'https://vip.brioi.com' })
  assert.equal(sd45.body.size, '1536x1920')

  const sd26 = resolveModelSpec(catalog, 'doubao-seedance-2-6-flash-261215', 'video')
  const sd26Sub = buildVideoSubmission(sd26, { prompt: 'ocean waves', duration: 6, resolution: '720p', aspect_ratio: '16:9' }, {
    uploadedRefs: [{ type: 'image', url: 'https://media.brioi.com/ref.png' }],
    baseUrl: 'https://vip.brioi.com',
  })
  assert.equal(sd26Sub.url, 'https://vip.brioi.com/api/v3/contents/generations/tasks')
  assert.equal(sd26Sub.taskPrefix, 'vid_volc')
  assert.equal(sd26Sub.body.ratio, '16:9')
  assert.equal(sd26Sub.body.content[1].role, 'reference_image')
  assert.throws(
    () => buildVideoSubmission(sd26, { prompt: 'x', duration: 5, resolution: '480p' }),
    /不支持分辨率 480p/,
  )
  const sdSub = buildImageSubmission(seedream, { prompt: '中文海报' }, {
    refUrls: ['https://media.brioi.com/ref.png'],
    baseUrl: 'https://vip.brioi.com',
  })
  assert.equal(sdSub.body.watermark, false)
  assert.deepEqual(sdSub.body.image_urls, ['https://media.brioi.com/ref.png'])
  assert.equal(sdSub.body.aspect_ratio, '1:1')

  const nb2 = resolveModelSpec(catalog, 'nano-banana-2', 'image')
  const nb2Sub = buildImageSubmission(nb2, { prompt: 'icon' }, { baseUrl: 'https://vip.brioi.com' })
  assert.equal(nb2Sub.body.aspect_ratio, '1:1')
  assert.equal(nb2Sub.body.image_size, '1K')

  const muse = resolveModelSpec(catalog, 'muse-image-2.0', 'image')
  const museSub = buildImageSubmission(muse, { prompt: 'portrait', style: 'cinematic' }, {
    refUrls: ['https://media.brioi.com/p.png'],
    baseUrl: 'https://vip.brioi.com',
  })
  assert.deepEqual(museSub.body.images, ['https://media.brioi.com/p.png'])
  assert.equal(museSub.body.style, 'cinematic')
})

test('video protocol payload builders enforce per-model rules', () => {
  const catalog = getBundledCatalog()

  const kling = resolveModelSpec(catalog, 'kling-4.5-preview', 'video')
  const klingSub = buildVideoSubmission(kling, { prompt: 'rainy bridge', duration: 5 }, {
    uploadedRefs: [
      { type: 'image', url: 'https://media.brioi.com/1.png', role: 'first_frame' },
      { type: 'image', url: 'https://media.brioi.com/2.png', role: 'last_frame' },
    ],
    baseUrl: 'https://vip.brioi.com',
  })
  assert.equal(klingSub.body.resolution, '480p')
  assert.equal(klingSub.body.ref[0].role, 'first_frame')
  assert.equal(klingSub.body.ref[1].role, 'last_frame')

  const pixverse = resolveModelSpec(catalog, 'pixverse-v7', 'video')
  assert.throws(() => buildVideoSubmission(pixverse, { prompt: 'clip' }, {
    uploadedRefs: [{ type: 'image', url: 'https://media.brioi.com/2.png', role: 'last_frame' }],
  }), /不支持尾帧/)

  const grok = resolveModelSpec(catalog, 'grok-imagine-video-1.5', 'video')
  const grokSub = buildVideoSubmission(grok, { prompt: 'clip' }, {
    uploadedRefs: [{ type: 'image', url: 'https://media.brioi.com/1.png', role: 'first_frame' }],
  })
  assert.equal('role' in grokSub.body.ref[0], false)

  const museVid = resolveModelSpec(catalog, 'muse-video-2.0', 'video')
  const museVidSub = buildVideoSubmission(museVid, { prompt: 'cinema', duration: 5, mute_voice: true }, {})
  assert.equal('resolution' in museVidSub.body, false)
  assert.equal(museVidSub.body.mute_voice, true)

  const omni = resolveModelSpec(catalog, 'omni-fast', 'video')
  const omniSub = buildVideoSubmission(omni, { prompt: 'drive', aspect_ratio: '9:16' }, {
    uploadedRefs: [{ type: 'image', url: 'https://media.brioi.com/a.png' }],
  })
  assert.equal(omniSub.body.size, '720x1280')
  assert.deepEqual(omniSub.body.images, ['https://media.brioi.com/a.png'])
})

test('extractGeminiImages follows inlineData -> fileData -> Markdown URL order and deduplicates', () => {
  const out = extractGeminiImages({
    candidates: [{
      content: {
        parts: [
          { text: '![img](https://cdn.example.com/a.png)' },
          { fileData: { mimeType: 'image/png', fileUri: 'https://cdn.example.com/a.png' } },
          { inlineData: { mimeType: 'image/png', data: TINY_PNG.toString('base64') } },
        ],
      },
    }],
  })
  assert.equal(out.length, 2)
  assert.equal(out[0].kind, 'inline')
  assert.equal(out[1].kind, 'url')
  assert.equal(out[1].url, 'https://cdn.example.com/a.png')
})

test('security invariants: redaction, media-view host whitelist, auth isolation, path confinement', async () => {
  assert.equal(sanitizeErrorText('Bearer sk-secret1234567890 failed'), 'Bearer *** failed')
  assert.equal(sanitizeErrorText('key sk-abcDEF123456'), 'key sk-***')

  assert.equal(buildMediaViewUrl('https://evil.example.com/x.mp4'), null)
  assert.equal(buildMediaViewUrl('http://dl.brioi.com/x.mp4'), null)
  assert.ok(buildMediaViewUrl('https://dl.brioi.com/path/video.mp4')?.startsWith('https://brioi.com/tools/media-view/?src='))

  assert.deepEqual(parseTaskId(encodeTaskId('vid', 'task_123')), { prefix: 'vid', rawId: 'task_123' })
  assert.equal(detectMimeFromBuffer(TINY_PNG), 'image/png')
  assert.equal(detectMimeFromBuffer(TINY_MP4), 'video/mp4')
  assert.equal(buildLocalImageMarkdown('C:\\Users\\a b\\c#1.png', '第 1 张'), '![第 1 张](C:/Users/a%20b/c%231.png)')

  // Auth header must ONLY go to same-origin gateway, never third-party CDN
  const seenHeaders = []
  const fakeFetch = async (url, opts) => {
    seenHeaders.push({ url, auth: opts?.headers?.Authorization || null })
    return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })
  }
  await downloadMediaUrl('https://vip.brioi.com/v1/videos/t1/content', { apiKey: 'sk-test12345678', baseUrl: 'https://vip.brioi.com', fetchImpl: fakeFetch })
  await downloadMediaUrl('https://cdn.thirdparty.example/v.mp4', { apiKey: 'sk-test12345678', baseUrl: 'https://vip.brioi.com', fetchImpl: fakeFetch })
  assert.equal(seenHeaders[0].auth, 'Bearer sk-test12345678')
  assert.equal(seenHeaders[1].auth, null)

  // Path confinement blocks escaping BRIOI_MEDIA_DIR
  const tmpDir = await mkdtemp(join(tmpdir(), 'brioi-mcp-path-'))
  const prevDir = process.env.BRIOI_MEDIA_DIR
  process.env.BRIOI_MEDIA_DIR = tmpDir
  try {
    await assert.rejects(() => resolveSavedMediaPath('/etc/passwd'), /安全限制/)
  } finally {
    if (prevDir === undefined) delete process.env.BRIOI_MEDIA_DIR
    else process.env.BRIOI_MEDIA_DIR = prevDir
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('end-to-end single-file dist/brioi-media-mcp.mjs over real Stdio JSON-RPC against mock Brioi API', async () => {
  const bundlePath = resolve(process.cwd(), 'dist/brioi-media-mcp.mjs')
  assert.ok(existsSync(bundlePath), 'Run npm run build before tests')

  const workDir = await mkdtemp(join(tmpdir(), 'brioi-mcp-e2e-'))
  const sampleLocalImg = join(workDir, 'source.png')
  await writeFile(sampleLocalImg, TINY_PNG)

  let putReceivedBytes = 0
  let mockBaseUrl = ''

  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const rawBody = Buffer.concat(chunks)

    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        data: [
          { id: 'nano-banana-3' },
          { id: 'gpt-image-2' },
          { id: 'seedance-2-5-flash' },
          { id: 'kling-4.5-preview' },
        ],
      }))
      return
    }
    if (req.method === 'POST' && req.url === '/v1/media/upload') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        success: true,
        data: {
          upload_url: `${mockBaseUrl}/mock-put-target`,
          upload_method: 'PUT',
          upload_headers: { 'Content-Type': 'image/png' },
          url: 'https://media.brioi.com/direct-upload/mock-ref.png',
          content_type: 'image/png',
          media_type: 'image',
        },
      }))
      return
    }
    if (req.method === 'PUT' && req.url === '/mock-put-target') {
      putReceivedBytes = rawBody.length
      res.writeHead(200)
      res.end()
      return
    }
    if (req.method === 'POST' && req.url === '/v1beta/models/nano-banana-3:generateContent') {
      const payload = JSON.parse(rawBody.toString('utf8'))
      assert.equal(req.headers['accept-encoding'], 'identity')
      // Local 1K reference image should be uploaded via /v1/media/upload and passed as fileData, not inlineData
      assert.equal(payload.contents[0].parts[1].fileData.fileUri, 'https://media.brioi.com/direct-upload/mock-ref.png')
      assert.equal(payload.contents[0].parts[1].inlineData, undefined)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        candidates: [{
          content: {
            parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG.toString('base64') } }],
          },
        }],
      }))
      return
    }
    if (req.method === 'POST' && req.url === '/v1/videos') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'task_vid_001', status: 'queued' }))
      return
    }
    if (req.method === 'GET' && req.url === '/v1/videos/task_vid_001') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        id: 'task_vid_001',
        status: 'completed',
        cost: 1.25,
        metadata: { url: `${mockBaseUrl}/v1/videos/task_vid_001/content` },
      }))
      return
    }
    if (req.method === 'GET' && req.url === '/v1/videos/task_vid_001/content') {
      assert.equal(req.headers.authorization, 'Bearer sk-mock-brioi-key-123456')
      res.writeHead(200, { 'Content-Type': 'video/mp4' })
      res.end(TINY_MP4)
      return
    }
    res.writeHead(404)
    res.end(JSON.stringify({ error: { message: `not found: ${req.url}` } }))
  })

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const port = server.address().port
  mockBaseUrl = `http://127.0.0.1:${port}`

  const mediaOutDir = join(workDir, 'out')
  const child = spawn(process.execPath, [bundlePath], {
    env: {
      ...process.env,
      BRIOI_API_KEY: 'sk-mock-brioi-key-123456',
      BRIOI_BASE_URL: mockBaseUrl,
      BRIOI_MEDIA_DIR: mediaOutDir,
      BRIOI_OFFLINE_CATALOG: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let stdoutBuf = ''
  const pending = new Map()
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8')
    let idx
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim()
      stdoutBuf = stdoutBuf.slice(idx + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve: resFn } = pending.get(msg.id)
        pending.delete(msg.id)
        resFn(msg)
      }
    }
  })

  let nextId = 1
  const rpc = (method, params = {}) => new Promise((resFn, rejFn) => {
    const id = nextId++
    const timer = setTimeout(() => {
      pending.delete(id)
      rejFn(new Error(`RPC timeout for ${method}`))
    }, 10_000)
    pending.set(id, {
      resolve: (msg) => { clearTimeout(timer); resFn(msg) },
    })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })

  try {
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    })
    assert.equal(init.result.serverInfo.name, 'brioi-media')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n')

    const toolsRes = await rpc('tools/list')
    const toolMap = new Map(toolsRes.result.tools.map((t) => [t.name, t]))
    assert.equal(toolMap.size, 5)
    assert.equal(toolMap.get('brioi_list_media_models').annotations.readOnlyHint, true)
    assert.equal(toolMap.get('brioi_get_media_task').annotations.readOnlyHint, true)
    assert.equal(toolMap.get('brioi_generate_image')._meta.ui.resourceUri, 'ui://brioi/media-card-v1.html')

    const galleryRes = await rpc('resources/read', { uri: 'ui://brioi/media-card-v1.html' })
    assert.equal(galleryRes.result.contents[0].mimeType, 'text/html;profile=mcp-app')
    assert.ok(galleryRes.result.contents[0].text.includes('Brioi Media'))

    const listRes = await rpc('tools/call', { name: 'brioi_list_media_models', arguments: {} })
    assert.ok(listRes.result.content[0].text.includes('nano-banana-3'))
    assert.ok(listRes.result.content[0].text.includes('seedance-2-5-flash'))

    const imgRes = await rpc('tools/call', {
      name: 'brioi_generate_image',
      arguments: { prompt: 'blue coffee cup', model: '香蕉', source_paths: [sampleLocalImg] },
    })
    assert.equal(imgRes.result.isError, false)
    assert.ok(imgRes.result.content[0].text.includes('!['))
    assert.ok(imgRes.result.content.some((c) => c.type === 'image'))

    const vidSubmit = await rpc('tools/call', {
      name: 'brioi_generate_video',
      arguments: { prompt: 'ocean waves', model: '即梦视频', first_frame: sampleLocalImg },
    })
    assert.ok(putReceivedBytes === TINY_PNG.length)
    assert.ok(vidSubmit.result.content[0].text.includes('vid:task_vid_001'))

    const vidGet = await rpc('tools/call', {
      name: 'brioi_get_media_task',
      arguments: { task_id: 'vid:task_vid_001' },
    })
    assert.ok(vidGet.result.content[0].text.includes('视频已生成并保存到本机'))
    const matchPath = /本地文件：`([^`]+)`/.exec(vidGet.result.content[0].text)
    assert.ok(matchPath && existsSync(matchPath[1]))
    assert.deepEqual(await readFile(matchPath[1]), TINY_MP4)
  } finally {
    child.kill()
    server.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('sync image timeout defaults to 300s and downloadMediaUrl retries once on transient 503', async () => {
  assert.equal(getSyncImageTimeoutMs(), 300_000)
  let attempts = 0
  const flakyFetch = async () => {
    attempts += 1
    if (attempts === 1) return new Response('busy', { status: 503 })
    return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })
  }
  const out = await downloadMediaUrl('https://media.brioi.com/a.png', {
    apiKey: '',
    baseUrl: 'https://vip.brioi.com',
    fetchImpl: flakyFetch,
  })
  assert.equal(attempts, 2)
  assert.deepEqual(out.bytes, TINY_PNG)
})
