---
name: brioi-media
description: 使用 Brioi 统一媒体 MCP 生成或编辑图片（Nano Banana 3、GPT Image 2/2.6、Seedream 5.5、Muse Image 2.0 等）以及生成视频（Seedance 2.5、Kling 4.5、Muse Video 2.0、PixVerse V7 等）。当用户要画图、做海报、改图、生视频、图生视频、查任务进度或打开已生成媒体时使用。
---

# Brioi 全媒体生成指南（图片 + 改图 + 视频）

全部生图、改图与视频生成统一通过 `brioi_media` MCP 工具（Codex 延迟工具命名空间 `mcp__brioi_media`）完成。调用按量消耗 Brioi 余额，仅在用户明确要求生成/编辑时调用，切勿擅自生成或读取/泄露密钥。

## 模型选择（精确 ID、名称或已登记别名）

- **矢量图** 用 `recraftv4_1_vector`。当前仅支持 1:1 文生图，返回静态 SVG。其他比例须先告知用户，不能静默改成方图。
- **Wan 3.0** 使用 `wan3.0-video` 或 `wan3.0-video-prime`。HappyWan 的 ID 是 `happywan`。
- **火山原生 Seedance** 使用完整的 `doubao-seedance-*` ID，保留任务前缀 `vid_volc:`。短 ID 走标准视频接口。模型不明时先查清单，勿猜测相近型号。

- **Midjourney** 用 `brioi_generate_image` 选 `mj_imagine`，每次生成一张四宫格。V9 可选 `mj-v9` 或在提示词末尾写 `--v 9`。用 `brioi_get_media_task` 续查 `mj:...`。用户要求提取单图时，告知另计费，再选 `mj_upscale`，传 `parent_task_id` 和对应 `button`（U1–U4），用新任务 ID 取图。
- **默认画图 / 高精度 / 多轮改图** → `nano-banana-3`（别名：香蕉、Nano Banana；默认 `1K`，支持 `2K`/`4K`/`8K`）
- **OpenAI 综合生图 / 精细改图 / GIF 动图** → `gpt-image-2`（要 GIF 动图时用 `gpt-image-2.6-flare` + `output_format: "gif"`）
- **中文海报排版 / 性价比生图** → `seedream-5.5`（别名：即梦、豆包画图）
- **写实摄影 / 多图风格迁移** → `muse-image-2.0`
- **默认做视频 / 快速性价比** → `seedance-2-5-flash`（别名：即梦视频；默认 `720p` 5s）或 `muse-video-2.0`（21:9 电影感）
- **电影感 / 首尾帧 / 样片升清** → `kling-4.5-preview`（别名：可灵；默认 `480p` 样片 5s，满意后再升清 1080p）
- **灵动短视频 / 动画** → `pixverse-v7`、`grok-imagine-video-1.5`
- HappyWan、HappyWan Prime 和 PixVerse V7 带参考视频时，`reference_video_seconds` 必填，按全部参考视频的实际时长求和，`duration` 只填输出时长。HappyWan 两版每段至少 2 秒、合计最多 45 秒，PixVerse V7 合计最多 30 秒。
- 不确定当前密钥有哪些模型或需要报参考单价时，先调用 `brioi_list_media_models`（只读免费）。

## 关键操作纪律

1. **生图与改图（`brioi_generate_image`）**：
   - 单张传 `prompt`；同题多版本传 `variants`（1–4）；不同描述批量传 `prompts`（最多 4 条并行）。
   - 修改本对话刚生成的图或用户电脑上的图，直接把绝对路径或刚生成的文件名传入 `source_paths`（工具会自动免费直传）。切勿凭空猜测本地文件路径。
   - **回复时必须原样保留工具返回的 Markdown 图片行**（每张独占一行，不要放进代码块），以便客户端直接渲染预览。
2. **视频生成（`brioi_generate_video` + `brioi_get_media_task`）**：
   - 视频属于异步任务，`brioi_generate_video` 会立即返回 `task_id`（`vid:...`）。把任务 ID 和预计耗时告诉用户即可，**切勿重复提交**。
   - 用户让查进度时，调用 `brioi_get_media_task` 传入原 `task_id`（可设 `wait_seconds: 15`）；完成后会自动下载 MP4 到本机并给出播放页链接。
   - 想立刻看视频时，可调用 `brioi_open_media` 用系统默认播放器打开已保存的 MP4。
3. **高价参数防误刷护栏**：
   - 未经用户明确要求，视频保持默认 `480p`/`720p` 与 `5s`，图片保持默认 `1K`。
   - 如果工具提示需要确认高价档位（如 `4k`/`2k` 视频、时长 `>10s` 或 `8K` 图片），先向用户说明参考费用，征得同意后再传 `confirm_high_cost: true`。
4. **超时防重复扣费**：
   - 若工具返回仍在生成中并附带 `task_id`，只能用 `brioi_get_media_task` 续查，严禁重新提交生图/生视频。
