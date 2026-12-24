import { isAbsolute, join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { validateImageOptions } from './midjourney.mjs'
import { checkImageCount, checkPrompt, checkVideoReferences } from './media-limits.mjs'
import {
  buildMediaViewUrl,
  downloadMediaUrl,
  fetchAvailableModelIds,
  finalizeVideoTask,
  getBaseUrl,
  loadApiKey,
  queryMediaTask,
  requireApiKey,
  referenceType,
  sanitizeErrorText,
  submitAndPollImage,
  submitVideoTask,
} from './brioi-client.mjs'
import {
  checkHighCostGuardrail,
  estimateVideoCny,
  findPricingRow,
  formatPricingHint,
  loadCatalog,
  loadPricing,
  resolveModelSpec,
} from './catalog.mjs'
import { GALLERY_RESOURCE_URI, registerGalleryResource } from './gallery.mjs'
import {
  buildLocalImageMarkdown,
  getMediaDir,
  openSavedMedia,
  saveImageBytes,
  saveVideoBytes,
} from './media-store.mjs'

export const SERVER_NAME = 'brioi-media'
export const SERVER_VERSION = '1.0.7'

function resolveUserPath(input) {
  const trimmed = String(input || '').trim()
  if (!trimmed) return ''
  if (/^https?:\/\//i.test(trimmed) || isAbsolute(trimmed)) return trimmed
  return join(getMediaDir(), trimmed)
}

async function persistImageItems(items, { apiKey, baseUrl, fetchImpl, outputDir, signal }) {
  const saved = []
  for (const item of items) {
    if (item.kind === 'inline') {
      const bytes = Buffer.from(item.data, 'base64')
      const out = await saveImageBytes(bytes, { mimeHint: item.mimeType, outputDir })
      saved.push({ ...out, sourceUrl: null })
    } else if (item.kind === 'url') {
      const dl = await downloadMediaUrl(item.url, { apiKey, baseUrl, fetchImpl, signal })
      const out = await saveImageBytes(dl.bytes, { mimeHint: item.mimeType || dl.contentType, outputDir })
      saved.push({ ...out, sourceUrl: item.url })
    }
  }
  return saved
}

export function createBrioiMediaServer(deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch
  const getKey = () => (deps.apiKey !== undefined ? deps.apiKey : requireApiKey())
  const getOptionalKey = () => (deps.apiKey !== undefined ? deps.apiKey : loadApiKey())
  const resolveBaseUrl = () => (deps.baseUrl || getBaseUrl())
  const openMediaImpl = deps.openMediaImpl || openSavedMedia
  const pollIntervalMs = deps.pollIntervalMs ?? 3000
  const pollTimeoutMs = deps.pollTimeoutMs ?? 120_000

  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  })

  registerGalleryResource(server)

  // 1. List available media models
  server.registerTool(
    'brioi_list_media_models',
    {
      title: '查看 Brioi 可用图片与视频模型',
      description: '查询当前 Brioi API 密钥实际有权调用的图片与视频模型清单、口语别名、支持画幅/时长和参考单价（只读不扣费）。不确定选什么模型时先调用本工具。',
      inputSchema: {
        kind: z.enum(['all', 'image', 'video']).optional().describe('筛选类型：all（默认）、image 或 video'),
        featured_only: z.boolean().optional().describe('是否仅展示主推主力模型（默认 false）'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args, { signal } = {}) => {
      try {
        const catalog = await loadCatalog({ fetchImpl })
        const pricing = await loadPricing({ fetchImpl })
        let availableIds = null
        let keyNote = ''
        const key = getOptionalKey()
        if (key) {
          try {
            availableIds = await fetchAvailableModelIds({
              apiKey: key,
              baseUrl: resolveBaseUrl(),
              fetchImpl,
              signal,
            })
          } catch (err) {
            keyNote = `（实时拉取 /v1/models 失败，暂展示完整目录：${sanitizeErrorText(err.message)}）`
          }
        } else {
          keyNote = '（未检测到 BRIOI_API_KEY，暂展示目录参考；生成前请先配置密钥）'
        }

        const kind = args?.kind || 'all'
        const featuredOnly = Boolean(args?.featured_only)
        const lines = []
        if (keyNote) lines.push(keyNote)
        lines.push(`默认主力生图：\`${catalog.defaultImageModel}\`｜默认主力生视频：\`${catalog.defaultVideoModel}\`｜输出目录：\`${getMediaDir()}\``)

        const renderSection = (sectionKind, title) => {
          const items = (catalog.models || []).filter((m) => {
            if (m.kind !== sectionKind) return false
            if (featuredOnly && !m.featured) return false
            if (availableIds && availableIds.size > 0 && !availableIds.has(m.id)) return false
            return true
          })
          if (items.length === 0) {
            lines.push(`\n### ${title}\n暂无可用模型（请确认当前密钥分组包含对应模型，推荐 \`auto\` 分组）。`)
            return
          }
          lines.push(`\n### ${title}（${items.length} 款）`)
          for (const m of items) {
            const priceHint = formatPricingHint(findPricingRow(pricing, m.id))
            const star = m.featured ? '★ ' : ''
            const caps = []
            if (m.maxPromptChars) caps.push(`提示词 ${m.minPromptChars ?? 1}–${m.maxPromptChars} 字符`)
            if (m.maxRefImages) caps.push(`最多 ${m.maxRefImages} 张参考图`)
            if (m.maxRefFiles) caps.push(`参考素材合计最多 ${m.maxRefFiles} 份`)
            if (m.sizes?.length) caps.push(`尺寸: ${m.sizes.join('/')}`)
            if (m.resolutions?.length) caps.push(`清晰度: ${m.resolutions.join('/')}`)
            if (m.minDuration && m.maxDuration) caps.push(`时长: ${m.minDuration}–${m.maxDuration}s`)
            if (m.aspectRatios?.length) caps.push(`比例: ${m.aspectRatios.slice(0, 6).join('/')}${m.aspectRatios.length > 6 ? '…' : ''}`)
            if (priceHint) caps.push(`参考价: ${priceHint}`)
            lines.push(`- ${star}**\`${m.id}\`**（${m.title}）：${m.summary}${caps.length ? `｜${caps.join(' · ')}` : ''}`)
          }
        }

        if (kind === 'all' || kind === 'image') renderSection('image', '图片生成与编辑模型')
        if (kind === 'all' || kind === 'video') renderSection('video', '视频生成模型')

        return { content: [{ type: 'text', text: lines.join('\n') }] }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `查询模型列表失败：${sanitizeErrorText(err.message)}` }],
        }
      }
    },
  )

  // 2. Generate / edit images
  server.registerTool(
    'brioi_generate_image',
    {
      title: 'Brioi 多模型生图与改图',
      description: '调用 Brioi 按量计费接口生成或编辑图片，自动保存高清原图到本机并输出预览。支持 Midjourney（mj_imagine 出四宫格，mj_upscale 单独计费提取一格，任务交给 brioi_get_media_task 续查）、Nano Banana 3、GPT Image 2/2.6、Seedream 5.5、Muse Image 2.0 等全系模型（支持中文别名如“香蕉”“即梦”“GPT”）。单张传 prompt，同题多版传 variants（1–4），多条不同描述传 prompts（2–4）。修改已有图传 source_paths（支持本机绝对路径或刚生成的文件名）。回复中请原样保留工具输出的 Markdown 图片行。',
      inputSchema: {
        prompt: z.string().trim().min(1).optional().describe('单张图片描述或编辑指令，Midjourney 参数写在末尾。mj_upscale 无需提示词。'),
        parent_task_id: z.string().trim().min(1).max(200).optional().describe('仅 mj_upscale，传已完成的四宫格任务 mj:...'),
        button: z.enum(['U1', 'U2', 'U3', 'U4']).optional().describe('仅 mj_upscale，按从左到右、从上到下选一格'),
        prompts: z.array(z.string().trim().min(1)).min(2).max(4).optional().describe('批量不同描述，一次并行生成 2–4 张（不可与 variants 或改图同用）'),
        model: z.string().trim().optional().describe('模型 ID 或中文别名（如 recraftv4_1_vector（仅 1:1 文字生成 SVG）、nano-banana-3、gpt-image-2、seedream-5.5、muse-image-2.0、即梦、香蕉），省略则自动选默认主力'),
        size: z.string().trim().optional().describe('分辨率或尺寸（如 1K/2K/4K/8K 或 1024x1024/1536x1024/auto）；8K 需用户确认并传 confirm_high_cost: true'),
        aspect_ratio: z.string().trim().optional().describe('画幅比例（如 1:1、16:9、9:16、4:3、3:4、21:9）'),
        quality: z.enum(['auto', 'low', 'medium', 'high']).optional().describe('仅 GPT Image 系列支持'),
        output_format: z.enum(['png', 'jpeg', 'webp', 'gif']).optional().describe('输出格式（gif 仅 gpt-image-2.6-* 支持）'),
        frame_count: z.number().int().min(2).max(16).optional().describe('仅 output_format="gif" 时有效：动图帧数（2–16，默认 9）'),
        frame_duration_ms: z.number().int().min(20).max(2000).optional().describe('仅 output_format="gif" 时有效：每帧毫秒数（20–2000，默认 200）'),
        variants: z.number().int().min(1).max(4).optional().describe('同一 prompt 并行生成 1–4 个版本'),
        source_paths: z.array(z.string().trim().min(1)).optional().describe('待编辑/参考的本机图片路径（绝对路径或 BrioiMedia 内文件名），自动免费直传'),
        source_urls: z.array(z.string().url()).optional().describe('待编辑/参考的公网 HTTPS 图片直链'),
        style: z.string().trim().optional().describe('风格指令（Muse Image 2.0 等支持）'),
        negative_prompt: z.string().trim().optional().describe('负向提示词（Muse Image 2.0 等支持）'),
        output_dir: z.string().trim().optional().describe('可选自定义保存目录，默认 ~/Downloads/BrioiMedia'),
        confirm_high_cost: z.boolean().optional().describe('请求 8K 等高价档位时，须向用户确认后传 true'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: {
        ui: { resourceUri: GALLERY_RESOURCE_URI },
        'openai/ui': { preferredModelDisplayMode: 'inline' },
      },
    },
    async (args, { signal } = {}) => {
      try {
        const hasPrompt = Boolean(args?.prompt)
        const hasPrompts = Array.isArray(args?.prompts) && args.prompts.length > 0
        if (hasPrompt === hasPrompts && !args.parent_task_id) {
          throw new Error('请在 prompt（单张/多版本）和 prompts（批量不同描述）中二选一')
        }
        const sourcePaths = (args?.source_paths || []).map(resolveUserPath).filter(Boolean)
        const sourceUrls = (args?.source_urls || []).filter(Boolean)
        if (hasPrompts && (args?.variants || sourcePaths.length > 0 || sourceUrls.length > 0)) {
          throw new Error('批量 prompts 模式不支持同时指定 variants 或参考图编辑')
        }

        const apiKey = getKey()
        const baseUrl = resolveBaseUrl()
        const catalog = await loadCatalog({ fetchImpl })
        let availableIds = null
        try {
          availableIds = await fetchAvailableModelIds({ apiKey, baseUrl, fetchImpl, signal })
        } catch {
          // Proceed with catalog fallback if /v1/models fails transiently.
        }

        const spec = resolveModelSpec(catalog, args?.model, 'image', availableIds)
        if (!spec) {
          throw new Error(`未识别的图片模型「${args?.model}」。请先调用 brioi_list_media_models 查看可用模型。`)
        }
        if (availableIds && availableIds.size > 0 && !availableIds.has(spec.id)) {
          throw new Error(`当前 API 密钥分组未开放模型「${spec.id}」。请换用 brioi_list_media_models 返回的可用模型，或在控制台改用 auto 分组密钥。`)
        }

        checkImageCount(spec, sourcePaths.length + sourceUrls.length)
        validateImageOptions(spec, args)
        if (spec.id !== 'mj_upscale') {
          for (const prompt of hasPrompts ? args.prompts : [args.prompt]) checkPrompt(spec, prompt)
        }
        const guardMsg = checkHighCostGuardrail(spec, args)
        if (guardMsg) {
          return { isError: true, content: [{ type: 'text', text: guardMsg }] }
        }

        const promptList = hasPrompts
          ? args.prompts
          : Array.from({ length: args?.variants || 1 }, () => args.prompt)

        const jobs = await Promise.all(
          promptList.map(async (singlePrompt, idx) => {
            try {
              const res = await submitAndPollImage(
                spec,
                { ...args, prompt: singlePrompt, source_paths: sourcePaths, source_urls: sourceUrls },
                { apiKey, baseUrl, fetchImpl, pollIntervalMs, pollTimeoutMs, signal },
              )
              if (res.status === 'completed') {
                const saved = await persistImageItems(res.items, {
                  apiKey,
                  baseUrl,
                  fetchImpl,
                  outputDir: args?.output_dir || '',
                  signal,
                })
                return { idx, status: 'completed', taskId: res.taskId, saved }
              }
              return { idx, status: res.status, taskId: res.taskId, error: res.error || null, saved: [] }
            } catch (err) {
              return { idx, status: 'failed', taskId: null, error: sanitizeErrorText(err.message), saved: [] }
            }
          }),
        )

        const lines = []
        const previews = []
        let okCount = 0

        for (const job of jobs) {
          if (job.status === 'completed' && job.saved.length > 0) {
            for (const file of job.saved) {
              okCount++
              lines.push(buildLocalImageMarkdown(file.path, `第 ${okCount} 张 · ${file.id}`))
              lines.push(`- 文件：\`${file.path}\`（模型：\`${spec.id}\`${job.taskId ? `，任务：\`${job.taskId}\`` : ''}）`)
              if (file.preview) previews.push(file.preview)
            }
          } else if (job.status === 'pending' && job.taskId) {
            lines.push(`- 第 ${job.idx + 1} 张仍在生成中，任务 ID：\`${job.taskId}\`。请稍后调用 \`brioi_get_media_task\` 查询并下载，切勿重新提交以免重复扣费。`)
          } else {
            lines.push(`- 第 ${job.idx + 1} 张失败：${job.error || '未知错误'}${job.taskId ? `（任务 ID：\`${job.taskId}\`）` : ''}`)
          }
        }

        return {
          isError: okCount === 0 && !jobs.some((j) => j.status === 'pending'),
          content: [{ type: 'text', text: lines.join('\n\n') }, ...previews],
        }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `生图失败：${sanitizeErrorText(err.message)}` }],
        }
      }
    },
  )

  // 3. Submit async video task (or finalize Kling 480p draft)
  server.registerTool(
    'brioi_generate_video',
    {
      title: 'Brioi 视频生成（异步提交）',
      description: '提交 Brioi 视频生成任务（支持 Seedance 2.5、Kling 4.5、Muse Video 2.0、PixVerse V7、Grok Video、HappyWan、Gemini Omni 等，支持文生视频、本机首尾帧与多参考素材）。为避免长时间卡住对话或超时，本工具提交后立即返回 task_id；生成通常需 1–5 分钟，请稍后调用 brioi_get_media_task 查询并自动下载成片。默认锁定经济档（480p/720p、5秒）；4k/2k 或超过 10 秒须先告知用户预估费用并确认后传 confirm_high_cost: true。',
      inputSchema: {
        prompt: z.string().trim().min(1).optional().describe('视频画面、动作、镜头与声音描述（万相 3.0 传入素材后可省略；升清 finalize_task_id 时可省略）'),
        model: z.string().trim().optional().describe('视频模型 ID 或中文别名（如 doubao-seedance-2-5-260628（火山原生）、wan3.0-video、seedance-2-5-flash、seedance-2-5、kling-4.5-preview、muse-video-2.0、pixverse-v7、即梦视频、可灵），省略则选默认主力'),
        duration: z.number().int().min(1).max(60).optional().describe('视频时长（整数秒，默认 5s；超过 10s 需 confirm_high_cost: true）'),
        resolution: z.string().trim().optional().describe('分辨率（如 480p、720p、1080p、2k、4k；4k/2k 需 confirm_high_cost: true）'),
        aspect_ratio: z.string().trim().optional().describe('画幅比例（如 16:9、9:16、1:1、21:9、4:3、3:4）'),
        first_frame: z.string().trim().optional().describe('首帧图片（本机路径或公网 HTTPS URL，本机文件自动免费直传）'),
        last_frame: z.string().trim().optional().describe('尾帧图片（本机路径或公网 HTTPS URL）'),
        reference_files: z.array(z.string().trim().min(1)).max(70).optional().describe('普通参考图片/视频/音频列表（本机路径或公网 HTTPS URL，在 prompt 中可用 @图片1、@视频1、@音频1 引用）'),
        reference_video_seconds: z.number().positive().max(360).optional().describe('所有参考视频的合计秒数，不含输出时长。HappyWan 标准版和 Prime（每段至少 2 秒，合计最多 45 秒）及 PixVerse V7（最多 30 秒）传入参考视频时必填。'),
        generate_audio: z.boolean().optional().describe('是否生成原生伴音（PixVerse / HappyWan 支持）'),
        mute_voice: z.boolean().optional().describe('人物静音仅保留环境音（Muse Video 2.0 支持）'),
        camera_motion: z.string().trim().optional().describe('运镜方式（Muse Video 2.0 支持，如 zoom_in、pan_left、orbit）'),
        style_preset: z.string().trim().optional().describe('画风预设（Muse Video 2.0 支持）'),
        finalize_task_id: z.string().trim().optional().describe('仅用于 Kling | Official 480p 样片 24h 内升清为 1080p 正片（独立计费）'),
        confirm_high_cost: z.boolean().optional().describe('请求 4k/2k 或超过 10 秒视频时，须先向用户确认费用后传 true'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, { signal } = {}) => {
      try {
        const apiKey = getKey()
        const baseUrl = resolveBaseUrl()

        if (args?.finalize_task_id) {
          const fin = await finalizeVideoTask(args.finalize_task_id, { apiKey, baseUrl, fetchImpl, signal })
          return {
            content: [{
              type: 'text',
              text: [
                `已提交 1080p 正片升清任务（原样片：\`${args.finalize_task_id}\`）。`,
                `- 新任务 ID：\`${fin.taskId}\``,
                `- 当前状态：\`${fin.rawStatus}\``,
                '请 1–3 分钟后调用 `brioi_get_media_task` 查询进度并自动下载 MP4，切勿重复提交。',
              ].join('\n'),
            }],
          }
        }

        const catalog = await loadCatalog({ fetchImpl })
        const pricing = await loadPricing({ fetchImpl })
        let availableIds = null
        try {
          availableIds = await fetchAvailableModelIds({ apiKey, baseUrl, fetchImpl, signal })
        } catch {
          // Proceed with catalog fallback.
        }

        const spec = resolveModelSpec(catalog, args?.model, 'video', availableIds)
        if (!spec) {
          throw new Error(`未识别的视频模型「${args?.model}」。请先调用 brioi_list_media_models(kind="video") 查看可用模型。`)
        }
        if (availableIds && availableIds.size > 0 && !availableIds.has(spec.id)) {
          throw new Error(`当前 API 密钥分组未开放视频模型「${spec.id}」。请换用 brioi_list_media_models 返回的可用模型，或使用 auto 分组密钥。`)
        }

        checkPrompt(spec, args.prompt, args.first_frame || args.last_frame || args.reference_files?.length)
        const types = (args.reference_files || []).map(referenceType)
        checkVideoReferences(spec, args, types)
        const hasRefVideo = types.includes('video')
        const hasRefImage = types.includes('image')
        if (args.reference_video_seconds && !hasRefVideo) throw new Error('reference_video_seconds requires a video in reference_files')
        const resLabel = args.resolution || spec.defaultResolution || 'default'
        const durLabel = args.duration ?? spec.defaultDuration ?? 5
        const est = estimateVideoCny(findPricingRow(pricing, spec.id), {
          modelId: spec.id, resolution: resLabel, duration: durLabel,
          hasRefVideo, hasRefImage, referenceVideoSeconds: args.reference_video_seconds,
        })
        const guardMsg = checkHighCostGuardrail(spec, args)
        if (guardMsg) {
          const priceNote = est !== null ? `（参考预估约 ¥${est}，实际以账号分组倍率为准）` : ''
          return { isError: true, content: [{ type: 'text', text: `${guardMsg}${priceNote}` }] }
        }

        const normalizedArgs = {
          ...args,
          first_frame: args?.first_frame ? resolveUserPath(args.first_frame) : undefined,
          last_frame: args?.last_frame ? resolveUserPath(args.last_frame) : undefined,
          reference_files: Array.isArray(args?.reference_files)
            ? args.reference_files.map(resolveUserPath).filter(Boolean)
            : undefined,
        }

        const submitted = await submitVideoTask(spec, normalizedArgs, { apiKey, baseUrl, fetchImpl, signal })
        const lines = [
          `已提交视频生成任务！`,
          `- 任务 ID：\`${submitted.taskId}\``,
          `- 模型：\`${submitted.model}\`（${resLabel} · ${durLabel}s · ${args?.aspect_ratio || spec.defaultAspectRatio || '16:9'}）`,
          ...(est !== null ? [`- 参考预估费用：约 ¥${est}（任务失败平台自动退回）`] : []),
          `- 当前状态：\`${submitted.rawStatus}\``,
          '',
          '视频渲染通常需要 1–5 分钟，现在可以继续处理其他事；稍后说“查一下视频好了没”，或调用 `brioi_get_media_task` 传入该 `task_id` 即可自动下载 MP4 到本机并获取播放链接。请勿重复提交。',
        ]
        return { content: [{ type: 'text', text: lines.join('\n') }] }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `提交视频任务失败：${sanitizeErrorText(err.message)}` }],
        }
      }
    },
  )

  // 4. Query media task & auto-download completed asset
  server.registerTool(
    'brioi_get_media_task',
    {
      title: '查询 Brioi 图片/视频任务并下载成品',
      description: '按 task_id（如 mj:xxx、vid:xxx、img_gen:xxx、img_edit:xxx）查询任务进度；任务完成后自动下载高清原图或 MP4 到本机 ~/Downloads/BrioiMedia，并返回预览或官网播放链接（只读不额外扣费）。',
      inputSchema: {
        task_id: z.string().trim().min(1).describe('任务 ID（优先原样传入前面返回的带前缀 task_id，如 vid:xxx、vid_volc:xxx、img_gen:xxx）'),
        kind: z.enum(['image', 'image_edit', 'midjourney', 'video', 'video_volcengine']).optional().describe('仅在 task_id 不带前缀时用于区分协议类型'),
        wait_seconds: z.number().int().min(0).max(30).optional().describe('若任务仍在进行中，最多短等多少秒再查一次（默认 0，上限 30）'),
        output_dir: z.string().trim().optional().describe('可选自定义保存目录，默认 ~/Downloads/BrioiMedia'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      _meta: {
        ui: { resourceUri: GALLERY_RESOURCE_URI },
        'openai/ui': { preferredModelDisplayMode: 'inline' },
      },
    },
    async (args, { signal } = {}) => {
      try {
        const apiKey = getKey()
        const baseUrl = resolveBaseUrl()
        const catalog = await loadCatalog({ fetchImpl })
        const waitMs = Math.min(30, Math.max(0, Number(args?.wait_seconds || 0))) * 1000
        const deadline = Date.now() + waitMs

        let result = await queryMediaTask(args.task_id, {
          apiKey,
          baseUrl,
          fetchImpl,
          fallbackKind: args?.kind || '',
          signal,
        })

        while (result.status === 'pending' && Date.now() < deadline && !signal?.aborted) {
          const interval = result.taskId.startsWith('mj:') ? Math.max(5000, pollIntervalMs) : pollIntervalMs
          if (result.taskId.startsWith('mj:') && Date.now() + interval > deadline) break
          await new Promise((r) => setTimeout(r, Math.min(interval, Math.max(500, deadline - Date.now()))))
          result = await queryMediaTask(args.task_id, {
            apiKey,
            baseUrl,
            fetchImpl,
            fallbackKind: args?.kind || '',
            signal,
          })
        }

        if (result.status === 'pending') {
          const progressText = result.progress !== null && result.progress !== undefined ? `（进度 ${String(result.progress).replace(/%$/, "")}%）` : ''
          return {
            content: [{
              type: 'text',
              text: `任务 \`${result.taskId}\` 仍在处理中：\`${result.rawStatus}\`${progressText}。请稍后再用 \`brioi_get_media_task\` 查询，不要重新提交。`,
            }],
          }
        }

        if (result.status !== 'completed') {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `任务 \`${result.taskId}\` 未交付：${result.error || '未知错误'}。请核对原任务与扣费，勿重复提交。`,
            }],
          }
        }

        // Completed: download and save locally
        if (result.kind === 'video') {
          const videoItem = result.items[0]
          const dl = await downloadMediaUrl(videoItem.url, { apiKey, baseUrl, fetchImpl, timeoutMs: 180_000, signal })
          const saved = await saveVideoBytes(dl.bytes, {
            mimeHint: dl.contentType,
            outputDir: args?.output_dir || '',
          })
          const sizeMb = (saved.size / (1024 * 1024)).toFixed(2)
          const viewUrl = buildMediaViewUrl(videoItem.url, catalog.mediaViewBaseUrl)
          const lines = [
            `视频已生成并保存到本机！`,
            `- 本地文件：\`${saved.path}\`（${sizeMb} MB）`,
            `- 任务 ID：\`${result.taskId}\``,
            ...(result.cost !== null && result.cost !== undefined ? [`- 实际扣费：${result.cost}`] : []),
            ...(viewUrl ? [`- 浏览器在线播放 / 下载：[打开 Brioi 播放器](${viewUrl})`] : []),
            ...(result.draft?.finalizable ? [`- 提示：该 480p 样片支持 24 小时内升清为 1080p 正片（可对 \`brioi_generate_video\` 传 \`finalize_task_id: "${result.taskId}"\`）`] : []),
            '',
            `可调用 \`brioi_open_media\` 传入 \`${saved.id}\` 直接用系统播放器打开播放。`,
          ]
          return { content: [{ type: 'text', text: lines.join('\n') }] }
        }

        // Completed image task
        const savedImages = await persistImageItems(result.items, {
          apiKey,
          baseUrl,
          fetchImpl,
          outputDir: args?.output_dir || '',
          signal,
        })
        const lines = []
        const previews = []
        savedImages.forEach((file, i) => {
          lines.push(buildLocalImageMarkdown(file.path, `第 ${i + 1} 张 · ${file.id}`))
          lines.push(`- 本地文件：\`${file.path}\`（任务 ID：\`${result.taskId}\`）`)
          if (file.preview) previews.push(file.preview)
        })
        const buttons = Object.keys(result.upscaleButtons || {})
        if (buttons.length) lines.push('单独计费提取一格可使用 mj_upscale，parent_task_id 为 ' + result.taskId + '，button 可选 ' + buttons.join('、'))
        return { content: [{ type: 'text', text: lines.join('\n\n') }, ...previews] }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `查询或下载任务失败：${sanitizeErrorText(err.message)}` }],
        }
      }
    },
  )

  // 5. Open saved media file or BrioiMedia directory safely
  server.registerTool(
    'brioi_open_media',
    {
      title: '用系统播放器打开已生成的图片或视频',
      description: '用系统默认程序打开 BrioiMedia 输出目录中的图片、视频或文件夹（仅允许打开 ~/Downloads/BrioiMedia 内的文件，规避聊天框内点 MP4 无法播放的问题）。',
      inputSchema: {
        target: z.string().trim().optional().describe('文件名或完整路径（省略则打开 ~/Downloads/BrioiMedia 文件夹）'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const opened = await openMediaImpl(args?.target || '')
        return { content: [{ type: 'text', text: `已用系统默认程序打开：\`${opened}\`` }] }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `打开媒体失败：${sanitizeErrorText(err.message)}` }],
        }
      }
    },
  )

  return server
}
