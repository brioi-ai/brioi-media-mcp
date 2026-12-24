import { buildImagine, buildUpscale, mjId, mjResult, mjSubmission, validateImageOptions } from './midjourney.mjs'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { detectMimeFromBuffer, readLocalMediaFile } from './media-store.mjs'

export const DEFAULT_BASE_URL = 'https://vip.brioi.com'
export const DEFAULT_SYNC_IMAGE_TIMEOUT_MS = 300_000

const MEDIA_VIEW_ALLOWED_HOSTS = new Set(['dl.brioi.com', 'media.brioi.com'])

export function getSyncImageTimeoutMs() {
  const raw = Number(process.env.BRIOI_SYNC_IMAGE_TIMEOUT_MS)
  if (Number.isFinite(raw) && raw >= 10_000 && raw <= 600_000) return Math.floor(raw)
  return DEFAULT_SYNC_IMAGE_TIMEOUT_MS
}

function requestSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function isTransientNetworkError(err) {
  if (!err || err.name === 'AbortError') return false
  const msg = String(err?.message || err)
  const code = String(err?.cause?.code || err?.code || '')
  return /fetch failed|ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR_|Premature close|other side closed|socket hang up|network/i.test(`${msg} ${code}`)
}

export function sanitizeErrorText(text) {
  return String(text || '')
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer ***')
    .replace(/\bsk-[A-Za-z0-9._-]{8,}\b/g, 'sk-***')
    .slice(0, 600)
}

export function getBaseUrl() {
  return String(process.env.BRIOI_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
}

export function loadApiKey() {
  const fromEnv = String(process.env.BRIOI_API_KEY || '').trim()
  if (fromEnv) return fromEnv
  const envFile = join(homedir(), '.brioi', 'media.env')
  if (existsSync(envFile)) {
    try {
      const content = readFileSync(envFile, 'utf8')
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const match = /^BRIOI_API_KEY\s*=\s*(.+)$/.exec(trimmed)
        if (match) {
          const val = match[1].trim().replace(/^["']|["']$/g, '')
          if (val) return val
        }
      }
    } catch {
      // Ignore unreadable file.
    }
  }
  return ''
}

export function requireApiKey() {
  const key = loadApiKey()
  if (!key) {
    throw new Error('未检测到 Brioi API 密钥（BRIOI_API_KEY）。请重新运行 Brioi 一键配置脚本，或在 ~/.brioi/media.env 中配置 BRIOI_API_KEY=sk-...')
  }
  return key
}

export function encodeTaskId(prefix, rawId) {
  const id = String(rawId || '').trim()
  if (!id) throw new Error('服务端未返回有效的 task_id')
  if (/^(mj|img_gen|img_edit|vid|vid_volc):/.test(id)) return id
  return `${prefix}:${id}`
}

export function parseTaskId(input, fallbackKind = '') {
  const raw = String(input || '').trim()
  if (!raw) throw new Error('task_id 不能为空')
  const match = /^(mj|img_gen|img_edit|vid|vid_volc):(.+)$/.exec(raw)
  if (match) {
    return { prefix: match[1], rawId: match[2].trim() }
  }
  if (fallbackKind === 'video_volcengine') return { prefix: 'vid_volc', rawId: raw }
  if (fallbackKind === 'midjourney') return { prefix: 'mj', rawId: raw }
  if (fallbackKind === 'video') return { prefix: 'vid', rawId: raw }
  if (fallbackKind === 'image_edit') return { prefix: 'img_edit', rawId: raw }
  return { prefix: 'img_gen', rawId: raw }
}

export function buildMediaViewUrl(rawUrl, mediaViewBaseUrl = 'https://brioi.com/tools/media-view/') {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return null
    if (!MEDIA_VIEW_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) return null
    const base = new URL(mediaViewBaseUrl)
    base.searchParams.set('src', rawUrl)
    return base.toString()
  } catch {
    return null
  }
}

async function parseJsonResponse(res, contextLabel) {
  const text = await res.text()
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : {}
  } catch {
    if (!res.ok) {
      throw new Error(`${contextLabel} 失败（HTTP ${res.status}）：${sanitizeErrorText(text)}`)
    }
    throw new Error(`${contextLabel} 返回了非 JSON 响应（HTTP ${res.status}）`)
  }
  if (!res.ok) {
    const msg = parsed?.error?.message || parsed?.message || parsed?.fail_reason || parsed?.description || text
    if (res.status === 401) {
      throw new Error(`Brioi API 密钥无效或已停用（HTTP 401）：${sanitizeErrorText(msg)}`)
    }
    if (res.status === 403) {
      throw new Error(`余额不足或当前密钥分组无该模型权限（HTTP 403）：${sanitizeErrorText(msg)}`)
    }
    throw new Error(`${contextLabel} 失败（HTTP ${res.status}）：${sanitizeErrorText(msg)}`)
  }
  return parsed
}

export async function fetchAvailableModelIds({
  apiKey = requireApiKey(),
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  signal,
} = {}) {
  const res = await fetchImpl(`${baseUrl}/v1/models`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    },
    signal: signal || AbortSignal.timeout(15_000),
  })
  const json = await parseJsonResponse(res, '查询可用模型列表')
  const ids = new Set()
  for (const item of Array.isArray(json?.data) ? json.data : []) {
    if (item && typeof item.id === 'string' && item.id.trim()) {
      ids.add(item.id.trim())
    }
  }
  return ids
}

async function uploadFileBuffer(file, {
  apiKey = requireApiKey(),
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  signal,
} = {}) {
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted()
    try {
      const initRes = await fetchImpl(`${baseUrl}/v1/media/upload`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          content_type: file.mimeType,
          size: file.size,
          filename: file.filename,
        }),
        signal: requestSignal(signal, 30_000),
      })
      const initJson = await parseJsonResponse(initRes, `申请媒体直传地址（${file.filename}）`)
      const data = initJson?.data || initJson
      if (!data?.upload_url || !data?.url) {
        throw new Error(`媒体上传接口未返回 upload_url 或 url（${file.filename}）`)
      }

      const putHeaders = { ...(data.upload_headers || {}) }
      if (!Object.keys(putHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        putHeaders['Content-Type'] = data.content_type || file.mimeType
      }
      const putRes = await fetchImpl(data.upload_url, {
        method: data.upload_method || 'PUT',
        headers: putHeaders,
        body: file.bytes,
        signal: requestSignal(signal, file.category === 'video' ? 180_000 : 90_000),
      })
      if (!putRes.ok) {
        const errText = await putRes.text().catch(() => '')
        const err = new Error(`直传文件失败（HTTP ${putRes.status}，${file.filename}）：${sanitizeErrorText(errText)}`)
        err.status = putRes.status
        throw err
      }
      return {
        url: data.url,
        mimeType: data.content_type || file.mimeType,
        category: data.media_type || file.category,
        filename: file.filename,
        size: file.size,
        expiresIn: data.expires_in,
      }
    } catch (err) {
      lastErr = err
      const retryable = err?.status === 502 || err?.status === 503 || err?.status === 504 || isTransientNetworkError(err)
      if (attempt === 0 && retryable && !signal?.aborted) {
        await sleep(500, undefined, { signal }).catch(() => {})
        continue
      }
      throw err
    }
  }
  throw lastErr
}

export async function uploadLocalMediaFile(filePath, {
  apiKey = requireApiKey(),
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  allowedCategories = ['image', 'video', 'audio'],
  signal,
} = {}) {
  const file = await readLocalMediaFile(filePath, { allowedCategories })
  return uploadFileBuffer(file, { apiKey, baseUrl, fetchImpl, signal })
}

export async function downloadMediaUrl(rawUrl, {
  apiKey = loadApiKey(),
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  timeoutMs = 120_000,
  signal,
} = {}) {
  const target = new URL(rawUrl)
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    throw new Error(`不支持的下载协议：${target.protocol}`)
  }
  const headers = {}
  // Only attach Brioi Authorization when fetching from the Brioi gateway itself (e.g. /v1/videos/{id}/content).
  try {
    const gatewayOrigin = new URL(baseUrl).origin
    if (apiKey && target.origin === gatewayOrigin) {
      headers.Authorization = `Bearer ${apiKey}`
    }
  } catch {
    // Ignore malformed baseUrl.
  }

  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted()
    try {
      const res = await fetchImpl(rawUrl, {
        method: 'GET',
        headers,
        signal: requestSignal(signal, timeoutMs),
      })
      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        const err = new Error(`下载媒体失败（HTTP ${res.status}）：${sanitizeErrorText(errText)}`)
        err.status = res.status
        throw err
      }
      const arrayBuf = await res.arrayBuffer()
      const bytes = Buffer.from(arrayBuf)
      const contentType = res.headers.get('content-type') || ''
      return { bytes, contentType }
    } catch (err) {
      lastErr = err
      const retryable = err?.status === 502 || err?.status === 503 || err?.status === 504 || isTransientNetworkError(err)
      if (attempt === 0 && retryable && !signal?.aborted) {
        await sleep(600, undefined, { signal }).catch(() => {})
        continue
      }
      throw err
    }
  }
  throw lastErr
}

export function extractGeminiImages(responseJson) {
  const results = []
  const seenUrls = new Set()
  const candidates = Array.isArray(responseJson?.candidates) ? responseJson.candidates : []

  for (const cand of candidates) {
    const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : []
    // Priority 1: inlineData
    for (const part of parts) {
      const inline = part?.inlineData || part?.inline_data
      if (inline && typeof inline.data === 'string' && inline.data.trim()) {
        results.push({
          kind: 'inline',
          mimeType: inline.mimeType || inline.mime_type || 'image/png',
          data: inline.data.trim(),
        })
      }
    }
    // Priority 2: fileData.fileUri
    for (const part of parts) {
      const fd = part?.fileData || part?.file_data
      const uri = typeof fd?.fileUri === 'string' ? fd.fileUri.trim() : typeof fd?.file_uri === 'string' ? fd.file_uri.trim() : ''
      if (uri && /^https?:\/\//i.test(uri) && !seenUrls.has(uri)) {
        seenUrls.add(uri)
        results.push({
          kind: 'url',
          mimeType: fd.mimeType || fd.mime_type || '',
          url: uri,
        })
      }
    }
    // Priority 3: Markdown image URL inside text
    for (const part of parts) {
      if (typeof part?.text !== 'string') continue
      const re = /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g
      let match
      while ((match = re.exec(part.text)) !== null) {
        const uri = match[1].trim()
        if (uri && !seenUrls.has(uri)) {
          seenUrls.add(uri)
          results.push({ kind: 'url', mimeType: '', url: uri })
        }
      }
    }
  }
  return results
}

export function buildImageSubmission(spec, params, { refUrls = [], inlineRefs = [], baseUrl = getBaseUrl() } = {}) {
  validateImageOptions(spec, params)
  if (spec.id === 'mj_upscale') throw new Error('Resolve the parent task before submitting mj_upscale.')
  const prompt = String(params.prompt || '').trim()
  if (!prompt) throw new Error('prompt 不能为空')
  if (spec.protocol === 'midjourney') return buildImagine(params, refUrls, baseUrl)
  const hasRefs = refUrls.length > 0 || inlineRefs.length > 0
  if (spec.protocol === 'recraft_svg') {
    if (hasRefs) throw new Error('Recraft Vector is text-only')
    return {
      mode: 'async_image', taskPrefix: 'img_gen',
      url: `${baseUrl}/v1/images/async/generations`,
      body: { model: spec.id, prompt, n: 1, aspect_ratio: params.aspect_ratio || spec.defaultAspectRatio },
    }
  }

  if (spec.protocol === 'gemini_sync') {
    const imageSize = String(params.size || spec.defaultSize || '1K').toUpperCase()
    const aspectRatio = String(params.aspect_ratio || spec.defaultAspectRatio || '1:1')
    const parts = [{ text: prompt }]
    for (const item of inlineRefs) {
      parts.push({ inlineData: { mimeType: item.mimeType, data: item.base64 } })
    }
    for (const ref of refUrls) {
      const fileUri = typeof ref === 'string' ? ref : ref.url
      const mimeType = (typeof ref === 'object' && ref?.mimeType)
        ? ref.mimeType
        : /\.jpe?g(\?|$)/i.test(fileUri)
          ? 'image/jpeg'
          : /\.webp(\?|$)/i.test(fileUri)
            ? 'image/webp'
            : /\.gif(\?|$)/i.test(fileUri)
              ? 'image/gif'
              : 'image/png'
      parts.push({ fileData: { mimeType, fileUri } })
    }
    return {
      mode: 'gemini_sync',
      url: `${baseUrl}/v1beta/models/${encodeURIComponent(spec.id)}:generateContent`,
      body: {
        contents: [{ role: 'user', parts }],
        generationConfig: {
          responseModalities: ['IMAGE'],
          imageConfig: { imageSize, aspectRatio },
        },
      },
    }
  }

  if (spec.protocol === 'openai_async_image') {
    const isEdit = hasRefs
    const body = {
      model: spec.id,
      prompt,
      n: 1,
    }
    if (params.size) body.size = String(params.size)
    if (params.quality) body.quality = String(params.quality)
    if (params.output_format) body.output_format = String(params.output_format)
    if (params.output_format === 'gif') {
      if (params.frame_count) body.frame_count = Number(params.frame_count)
      if (params.frame_duration_ms) body.frame_duration_ms = Number(params.frame_duration_ms)
    }
    if (isEdit) {
      body.images = refUrls
    }
    return {
      mode: 'async_image',
      taskPrefix: isEdit ? 'img_edit' : 'img_gen',
      url: `${baseUrl}/v1/images/async/${isEdit ? 'edits' : 'generations'}`,
      pollUrlBase: `${baseUrl}/v1/images/async/${isEdit ? 'edits' : 'generations'}`,
      body,
    }
  }

  if (spec.protocol === 'muse_async_image') {
    const body = {
      model: spec.id,
      prompt,
      aspect_ratio: String(params.aspect_ratio || spec.defaultAspectRatio || '1:1'),
      n: 1,
    }
    if (hasRefs) body.images = refUrls
    if (params.style) body.style = String(params.style)
    if (params.negative_prompt) body.negative_prompt = String(params.negative_prompt)
    if (params.output_format) body.output_format = String(params.output_format)
    return {
      mode: 'async_image',
      taskPrefix: 'img_gen',
      url: `${baseUrl}/v1/images/async/generations`,
      pollUrlBase: `${baseUrl}/v1/images/async/generations`,
      body,
    }
  }

  if (spec.protocol === 'seedream_async') {
    const SEEDREAM_1K = {
      '1:1': '1024x1024', '16:9': '1376x768', '9:16': '768x1376',
      '3:2': '1264x848', '2:3': '848x1264', '4:3': '1200x896', '3:4': '896x1200',
      '4:5': '928x1152', '5:4': '1152x928', '21:9': '1792x768', '9:21': '768x1792',
    }
    const SEEDREAM_2K = {
      '1:1': '2048x2048', '16:9': '1920x1080', '9:16': '1080x1920',
      '3:2': '1536x1024', '2:3': '1024x1536', '4:3': '1536x1152', '3:4': '1152x1536',
      '4:5': '1536x1920', '5:4': '1920x1536', '21:9': '2016x864', '9:21': '864x2016',
    }
    const body = {
      model: spec.id,
      prompt,
      n: 1,
    }
    const ratio = String(params.aspect_ratio || spec.defaultAspectRatio || '1:1')
    const rawSize = String(params.size || '').trim()
    if (rawSize && /^\d+x\d+$/i.test(rawSize)) {
      body.size = rawSize.toLowerCase()
    } else if (/^1k$/i.test(rawSize)) {
      body.size = SEEDREAM_1K[ratio] || '1024x1024'
    } else if (/^2k$/i.test(rawSize) || ratio === '4:5' || ratio === '5:4') {
      body.size = SEEDREAM_2K[ratio] || '2048x2048'
    } else {
      body.aspect_ratio = ratio
    }
    if (spec.id === 'seedream-5.5') body.watermark = false
    if (hasRefs) body.image_urls = refUrls
    return {
      mode: 'async_image',
      taskPrefix: 'img_gen',
      url: `${baseUrl}/v1/images/async/generations`,
      pollUrlBase: `${baseUrl}/v1/images/async/generations`,
      body,
    }
  }

  // Default: nano_async_image (nano-banana-2, nano-banana-pro, gemini-3.1-flash-image, gemini-3.0-pro-image)
  const body = {
    model: spec.id,
    prompt,
    image_size: String(params.size || spec.defaultSize || '1K').toUpperCase(),
    aspect_ratio: String(params.aspect_ratio || spec.defaultAspectRatio || '1:1'),
    n: 1,
  }
  if (hasRefs) body.image_urls = refUrls
  return {
    mode: 'async_image',
    taskPrefix: 'img_gen',
    url: `${baseUrl}/v1/images/async/generations`,
    pollUrlBase: `${baseUrl}/v1/images/async/generations`,
    body,
  }
}

export function buildVideoSubmission(spec, params, { uploadedRefs = [], baseUrl = getBaseUrl() } = {}) {
  const prompt = String(params.prompt || '').trim()
  if (!prompt && !(spec.promptOptionalWithMedia && uploadedRefs.length)) throw new Error('prompt 不能为空')

  if (spec.protocol === 'video_volcengine') {
    const duration = Number(params.duration ?? spec.defaultDuration ?? 5)
    if (spec.minDuration && duration < spec.minDuration) {
      throw new Error(`${spec.id} 时长不能小于 ${spec.minDuration} 秒`)
    }
    if (spec.maxDuration && duration > spec.maxDuration) {
      throw new Error(`${spec.id} 时长不能超过 ${spec.maxDuration} 秒`)
    }
    const resolution = String(params.resolution || spec.defaultResolution || '720p').toLowerCase()
    if (Array.isArray(spec.resolutions) && !spec.resolutions.map((r) => r.toLowerCase()).includes(resolution)) {
      throw new Error(`${spec.id} 不支持分辨率 ${resolution}，可选：${spec.resolutions.join(' / ')}`)
    }
    const content = [{ type: 'text', text: prompt }]
    for (const item of uploadedRefs) {
      if (item.role === 'first_frame' || item.role === 'last_frame') {
        if (spec.supportsFirstLastFrame === false) {
          throw new Error(`${spec.id} 不支持严格首尾帧（${item.role}），请改用 reference_files 普通参考图`)
        }
        content.push({ type: 'image_url', image_url: { url: item.url }, role: item.role })
      } else if (item.type === 'video') {
        content.push({ type: 'video_url', video_url: { url: item.url }, role: 'reference_video' })
      } else if (item.type === 'audio') {
        content.push({ type: 'audio_url', audio_url: { url: item.url }, role: 'reference_audio' })
      } else {
        content.push({ type: 'image_url', image_url: { url: item.url }, role: 'reference_image' })
      }
    }
    const body = {
      model: spec.id,
      content,
      resolution,
      ratio: String(params.aspect_ratio || spec.defaultAspectRatio || '16:9'),
      watermark: false,
      duration,
    }
    if (typeof params.generate_audio === 'boolean') {
      body.generate_audio = params.generate_audio
    }
    return {
      url: `${baseUrl}/api/v3/contents/generations/tasks`,
      taskPrefix: 'vid_volc',
      body,
    }
  }

  if (spec.protocol === 'video_v1_omni') {
    const aspect = String(params.aspect_ratio || spec.defaultAspectRatio || '16:9')
    const size = aspect === '9:16' ? '720x1280' : '1280x720'
    const body = {
      model: spec.id,
      prompt,
      size,
    }
    const images = uploadedRefs.filter((r) => r.type === 'image').map((r) => r.url)
    const videos = uploadedRefs.filter((r) => r.type === 'video').map((r) => r.url)
    if (images.length > 0) body.images = images
    if (videos.length > 0) body.videos = videos
    return {
      url: `${baseUrl}/v1/videos`,
      taskPrefix: 'vid',
      body,
    }
  }

  const duration = Number(params.duration ?? spec.defaultDuration ?? 5)
  if (spec.minDuration && duration < spec.minDuration) {
    throw new Error(`${spec.id} 时长不能小于 ${spec.minDuration} 秒`)
  }
  if (spec.maxDuration && duration > spec.maxDuration) {
    throw new Error(`${spec.id} 时长不能超过 ${spec.maxDuration} 秒`)
  }

  const body = {
    model: spec.id,
    ...(prompt ? { prompt } : {}),
    duration,
    aspect_ratio: String(params.aspect_ratio || spec.defaultAspectRatio || '16:9'),
  }
  const resolution = params.resolution || spec.defaultResolution
  if (resolution && spec.id !== 'muse-video-2.0') {
    body.resolution = String(resolution)
  }

  if (uploadedRefs.length > 0) {
    const allowRoles = spec.supportsRefRoles !== false
    body.ref = uploadedRefs.map((item) => {
      const entry = { type: item.type, url: item.url }
      if (allowRoles && item.role) {
        if (item.role === 'last_frame' && spec.supportsFirstFrameOnly) {
          throw new Error(`${spec.id} 仅支持单首帧（first_frame），不支持尾帧（last_frame）`)
        }
        entry.role = item.role
      } else if (spec.id === 'kling-4.5-preview' && item.type === 'image') {
        entry.role = 'reference_image'
      }
      return entry
    })
  }

  if (spec.id.startsWith('wan3.0-')) {
    body.ratio = body.aspect_ratio
    delete body.aspect_ratio
    body.resolution = resolution.toUpperCase()
    if (body.ref) {
      body.media = body.ref.map(r => ({ type: r.role || 'reference_' + r.type, url: r.url }))
      delete body.ref
    }
  }
  if (spec.id === 'pixverse-v7' && typeof params.generate_audio === 'boolean') {
    body.generate_audio = params.generate_audio
  }
  if ((spec.id === 'happywan' || spec.id === 'happywan-prime') && typeof params.generate_audio === 'boolean') {
    body.audio = params.generate_audio
  }
  if (spec.id === 'muse-video-2.0') {
    if (typeof params.mute_voice === 'boolean') body.mute_voice = params.mute_voice
    if (params.camera_motion) body.camera_motion = String(params.camera_motion)
    if (params.style_preset) body.style_preset = String(params.style_preset)
  }

  return {
    url: `${baseUrl}/v1/videos`,
    body,
  }
}

export async function submitAndPollImage(spec, params, {
  apiKey = requireApiKey(),
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  pollTimeoutMs = 120_000,
  pollIntervalMs = 3000,
  syncTimeoutMs = getSyncImageTimeoutMs(),
  signal,
} = {}) {
  if (spec.id === 'mj_upscale') validateImageOptions(spec, params)
  const sourcePaths = Array.isArray(params.source_paths) ? params.source_paths : []
  const sourceUrls = Array.isArray(params.source_urls) ? params.source_urls : []
  const sizeUpper = String(params.size || spec.defaultSize || '1K').toUpperCase()
  const mustInlineForGemini = spec.protocol === 'gemini_sync' &&
    Array.isArray(spec.requiresInlineRefForSizes) &&
    spec.requiresInlineRefForSizes.map((s) => s.toUpperCase()).includes(sizeUpper)

  const refUrls = [...sourceUrls]
  const inlineRefs = []

  if (spec.protocol === 'gemini_sync') {
    for (const p of sourcePaths) {
      const local = await readLocalMediaFile(p, { allowedCategories: ['image'] })
      if (mustInlineForGemini) {
        inlineRefs.push({ mimeType: local.mimeType, base64: local.bytes.toString('base64') })
      } else {
        // Upload local reference images via free /v1/media/upload (HK direct upload) for 1K/2K/4K instead of pushing huge base64 POST bodies through ALB.
        try {
          const uploaded = await uploadFileBuffer(local, { apiKey, baseUrl, fetchImpl, signal })
          refUrls.push({ url: uploaded.url, mimeType: uploaded.mimeType || local.mimeType })
        } catch (err) {
          if (signal?.aborted) throw err
          inlineRefs.push({ mimeType: local.mimeType, base64: local.bytes.toString('base64') })
        }
      }
    }
    if (mustInlineForGemini && refUrls.length > 0) {
      const convertedUrls = refUrls.splice(0, refUrls.length)
      for (const u of convertedUrls) {
        const dl = await downloadMediaUrl(typeof u === 'string' ? u : u.url, { apiKey, baseUrl, fetchImpl, signal })
        const mime = detectMimeFromBuffer(dl.bytes) || dl.contentType.split(';')[0].trim() || 'image/png'
        inlineRefs.push({ mimeType: mime, base64: dl.bytes.toString('base64') })
      }
    }
  } else {
    for (const p of sourcePaths) {
      const uploaded = await uploadLocalMediaFile(p, { apiKey, baseUrl, fetchImpl, allowedCategories: ['image'], signal })
      refUrls.push(uploaded.url)
    }
  }

  const sub = spec.id === 'mj_upscale'
    ? buildUpscale(await queryMediaTask(params.parent_task_id, {
        apiKey, baseUrl, fetchImpl, signal, fallbackKind: 'midjourney',
      }), params.button, baseUrl)
    : buildImageSubmission(spec, params, { refUrls, inlineRefs, baseUrl })
  signal?.throwIfAborted()
  const res = await fetchImpl(sub.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(sub.mode === 'gemini_sync' ? { 'Accept-Encoding': 'identity' } : {}),
    },
    body: JSON.stringify(sub.body),
    signal: requestSignal(signal, sub.mode === 'gemini_sync' ? Math.max(syncTimeoutMs, pollTimeoutMs) : 45_000),
  })
  const json = await parseJsonResponse(res, `提交生图请求（${spec.id}）`)

  // Return the receipt immediately. Poll via get_task even for a single grid.
  if (sub.taskPrefix === 'mj') return mjSubmission(json, sanitizeErrorText)
  if (sub.mode === 'gemini_sync') {
    const items = extractGeminiImages(json)
    if (items.length === 0) {
      const textHint = json?.candidates?.[0]?.content?.parts?.find((p) => typeof p?.text === 'string')?.text || ''
      throw new Error(`模型未返回图片内容${textHint ? `：${sanitizeErrorText(textHint)}` : ''}`)
    }
    return { status: 'completed', taskId: null, items }
  }

  const rawTaskId = json?.task_id || json?.id || json?.data?.task_id
  if (!rawTaskId) {
    throw new Error(`异步生图响应缺少 task_id：${sanitizeErrorText(JSON.stringify(json))}`)
  }
  const fullTaskId = encodeTaskId(sub.taskPrefix, rawTaskId)

  const deadline = Date.now() + pollTimeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      return { status: 'pending', taskId: fullTaskId, items: [] }
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs))
    const polled = await queryMediaTask(fullTaskId, { apiKey, baseUrl, fetchImpl, signal })
    if (polled.status === 'completed' || polled.status === 'failed') {
      return polled
    }
  }

  return { status: 'pending', taskId: fullTaskId, items: [] }
}

export function referenceType(input) {
  const path = input.split(/[?#]/, 1)[0]
  if (/\.(mp4|mov|webm)$/i.test(path)) return 'video'
  if (/\.(mp3|wav|m4a|aac|ogg)$/i.test(path)) return 'audio'
  return 'image'
}

export async function submitVideoTask(spec, params, {
  apiKey = requireApiKey(),
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  signal,
} = {}) {
  const uploadedRefs = []

  // Helper to append a local path or public URL with optional role
  async function addRef(input, role = '') {
    const raw = String(input || '').trim()
    if (!raw) return
    const type = role ? 'image' : referenceType(raw)
    if (/^https?:\/\//i.test(raw)) {
      uploadedRefs.push({ type, url: raw, ...(role ? { role } : {}) })
      return
    }
    // Keep local file contents consistent with the type used for validation and pricing.
    const uploaded = await uploadLocalMediaFile(raw, { apiKey, baseUrl, fetchImpl, signal, allowedCategories: [type] })
    uploadedRefs.push({ type: uploaded.category, url: uploaded.url, ...(role ? { role } : {}) })
  }

  if (params.first_frame) await addRef(params.first_frame, 'first_frame')
  if (params.last_frame) await addRef(params.last_frame, 'last_frame')
  for (const item of Array.isArray(params.reference_files) ? params.reference_files : []) {
    await addRef(item)
  }

  const sub = buildVideoSubmission(spec, params, { uploadedRefs, baseUrl })
  const res = await fetchImpl(sub.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(sub.body),
    signal: signal || AbortSignal.timeout(45_000),
  })
  const json = await parseJsonResponse(res, `提交视频任务（${spec.id}）`)
  const rawTaskId = json?.id || json?.task_id || json?.data?.id
  if (!rawTaskId) {
    throw new Error(`视频接口未返回任务 ID：${sanitizeErrorText(JSON.stringify(json))}`)
  }
  return {
    taskId: encodeTaskId(sub.taskPrefix || 'vid', rawTaskId),
    rawStatus: json?.status || 'queued',
    model: spec.id,
  }
}

export async function finalizeVideoTask(taskIdInput, {
  apiKey = requireApiKey(),
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  signal,
} = {}) {
  const { rawId } = parseTaskId(taskIdInput, 'video')
  const res = await fetchImpl(`${baseUrl}/v1/videos/${encodeURIComponent(rawId)}/finalize`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ resolution: '1080p' }),
    signal: signal || AbortSignal.timeout(30_000),
  })
  const json = await parseJsonResponse(res, '升清 1080p 正片（finalize）')
  const newRawId = json?.id || json?.task_id
  if (!newRawId) {
    throw new Error(`finalize 未返回新任务 ID：${sanitizeErrorText(JSON.stringify(json))}`)
  }
  return {
    taskId: encodeTaskId('vid', newRawId),
    rawStatus: json?.status || 'queued',
  }
}

export async function queryMediaTask(taskIdInput, {
  apiKey = requireApiKey(),
  baseUrl = getBaseUrl(),
  fetchImpl = fetch,
  fallbackKind = '',
  signal,
} = {}) {
  const { prefix, rawId } = parseTaskId(taskIdInput, fallbackKind)
  const fullTaskId = `${prefix}:${rawId}`

  if (prefix === 'mj') {
    const res = await fetchImpl(baseUrl + '/mj/task/' + mjId(rawId) + '/fetch', {
      method: 'GET', headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' }, signal: requestSignal(signal, 30_000),
    })
    return mjResult(rawId, await parseJsonResponse(res, 'Query Midjourney task'), sanitizeErrorText)
  }

  if (prefix === 'vid_volc') {
    const res = await fetchImpl(`${baseUrl}/api/v3/contents/generations/tasks/${encodeURIComponent(rawId)}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: signal || AbortSignal.timeout(30_000),
    })
    const json = await parseJsonResponse(res, `查询火山视频任务（${fullTaskId}）`)
    const statusLower = String(json?.status || '').toLowerCase()
    if (statusLower === 'succeeded' || statusLower === 'completed' || statusLower === 'success') {
      const videoUrl = json?.content?.video_url || json?.metadata?.url || json?.result_url || ''
      if (!videoUrl) {
        return {
          status: 'failed',
          kind: 'video',
          taskId: fullTaskId,
          rawStatus: json?.status,
          error: '视频任务返回成功但缺少 content.video_url',
          items: [],
        }
      }
      return {
        status: 'completed',
        kind: 'video',
        taskId: fullTaskId,
        rawStatus: json?.status,
        cost: json?.cost ?? null,
        draft: null,
        items: [{ kind: 'video_url', url: videoUrl }],
      }
    }
    if (statusLower === 'failed' || statusLower === 'cancelled' || statusLower === 'expired' || statusLower === 'error') {
      const reason = json?.error?.message || json?.message || `视频任务状态：${json?.status || statusLower}`
      return {
        status: 'failed',
        kind: 'video',
        taskId: fullTaskId,
        rawStatus: json?.status,
        error: sanitizeErrorText(reason),
        items: [],
      }
    }
    return {
      status: 'pending',
      kind: 'video',
      taskId: fullTaskId,
      rawStatus: json?.status || 'running',
      progress: json?.progress ?? null,
      items: [],
    }
  }

  if (prefix === 'vid') {
    const res = await fetchImpl(`${baseUrl}/v1/videos/${encodeURIComponent(rawId)}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: signal || AbortSignal.timeout(30_000),
    })
    const json = await parseJsonResponse(res, `查询视频任务（${fullTaskId}）`)
    const statusLower = String(json?.status || '').toLowerCase()
    if (statusLower === 'completed' || statusLower === 'succeeded' || statusLower === 'success') {
      const videoUrl = json?.metadata?.url || json?.result_url || json?.url || `${baseUrl}/v1/videos/${encodeURIComponent(rawId)}/content`
      return {
        status: 'completed',
        kind: 'video',
        taskId: fullTaskId,
        rawStatus: json?.status,
        cost: json?.cost ?? null,
        draft: json?.metadata?.draft || null,
        items: [{ kind: 'video_url', url: videoUrl }],
      }
    }
    if (statusLower === 'failed' || statusLower === 'failure' || statusLower === 'error') {
      const reason = json?.error?.message || json?.fail_reason || json?.message || '任务执行失败'
      return {
        status: 'failed',
        kind: 'video',
        taskId: fullTaskId,
        rawStatus: json?.status,
        error: sanitizeErrorText(reason),
        items: [],
      }
    }
    return {
      status: 'pending',
      kind: 'video',
      taskId: fullTaskId,
      rawStatus: json?.status || 'in_progress',
      progress: json?.progress ?? null,
      items: [],
    }
  }

  // Image async task (img_gen or img_edit)
  const route = prefix === 'img_edit' ? 'edits' : 'generations'
  const res = await fetchImpl(`${baseUrl}/v1/images/async/${route}/${encodeURIComponent(rawId)}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    },
    signal: signal || AbortSignal.timeout(30_000),
  })
  const json = await parseJsonResponse(res, `查询图片任务（${fullTaskId}）`)
  const statusUpper = String(json?.status || '').toUpperCase()
  if (statusUpper === 'SUCCESS' || statusUpper === 'SUCCEEDED' || statusUpper === 'COMPLETED') {
    const rawImages = Array.isArray(json?.images)
      ? json.images
      : Array.isArray(json?.data)
        ? json.data
        : []
    const items = []
    for (const img of rawImages) {
      if (typeof img === 'string' && img.trim()) {
        items.push({ kind: 'url', url: img.trim(), mimeType: '' })
      } else if (img && typeof img.url === 'string' && img.url.trim()) {
        items.push({ kind: 'url', url: img.url.trim(), mimeType: '' })
      } else if (img && typeof img.b64_json === 'string' && img.b64_json.trim()) {
        items.push({ kind: 'inline', data: img.b64_json.trim(), mimeType: 'image/png' })
      }
    }
    if (items.length === 0) {
      return { status: 'failed', kind: 'image', taskId: fullTaskId, error: '任务返回成功但缺少图片结果 URL', items: [] }
    }
    return { status: 'completed', kind: 'image', taskId: fullTaskId, items }
  }
  if (statusUpper === 'FAILURE' || statusUpper === 'FAILED' || statusUpper === 'ERROR') {
    const reason = json?.fail_reason || json?.error?.message || json?.message || '图片生成失败'
    return { status: 'failed', kind: 'image', taskId: fullTaskId, error: sanitizeErrorText(reason), items: [] }
  }
  return {
    status: 'pending',
    kind: 'image',
    taskId: fullTaskId,
    rawStatus: json?.status || 'IN_PROGRESS',
    items: [],
  }
}
