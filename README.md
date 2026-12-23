# Brioi Media MCP

Zero-dependency single-file MCP server for **Brioi** multimodal image generation, image editing, and video generation across **Codex Desktop**, **Claude Desktop**, **WorkBuddy**, **Claude Code**, and **Cursor**.

- **Zero runtime dependencies**: bundled into a single `dist/brioi-media-mcp.mjs` file (Node 20+ only — no `npm install`, no `node_modules`, no `sharp`, no unsigned `.exe`).
- **Full Brioi multimodal catalog** (auto-refreshed from `https://brioi.com/tools/media-catalog.json` + filtered by your key's live `GET /v1/models`):
  - **Images & Editing**: `mj_imagine` / `mj_upscale`, `nano-banana-3` (1K–8K), `gpt-image-2` / `2.6` (with GIF), `seedream-5.5`, `muse-image-2.0`, `nano-banana-2` / `pro`, `gemini-3.1-flash-image`, `gemini-3.0-pro-image`
  - **Videos**: `seedance-2-5-flash`, `seedance-2-5`, `kling-4.5-preview` (with 480p → 1080p finalize), `muse-video-2.0`, `pixverse-v7`, `kling-4.0`, `grok-imagine-video-1.5`, `happywan`, `gemini-omni-1.2-flash`, `omni-fast`
- **Local reference upload & auto-save**: uploads local images/videos/audio via Brioi's free `POST /v1/media/upload`, and automatically saves generated images and MP4 videos to `~/Downloads/BrioiMedia/`.
- **Wallet guardrails**: defaults to economical tiers (`1K` images, `480p`/`720p` 5s videos) and requires explicit user confirmation (`confirm_high_cost: true`) before submitting `8K` images, `4k`/`2k` videos, or clips longer than 10s.

## Tools

| Tool | Read-Only | Purpose |
| --- | :---: | --- |
| `brioi_list_media_models` | Yes | Lists models enabled for your Brioi key with live pricing hints |
| `brioi_generate_image` | No | Generates or edits 1–4 images, saves full-res locally, returns Markdown + preview + `ui://` gallery |
| `brioi_generate_video` | No | Submits async video generation (or Kling 480p → 1080p finalize) and returns `task_id` immediately |
| `brioi_get_media_task` | Yes | Checks task status and downloads finished images/MP4s to `~/Downloads/BrioiMedia/` |
| `brioi_open_media` | Yes | Opens a saved image, video, or folder inside `~/Downloads/BrioiMedia/` with the OS default player |

## Video references

- With video references, supply their combined duration in `reference_video_seconds`. Keep `duration` for the output. [HappyWan and Prime](https://docs.brioi.com/2556108m0.md) require at least 2s per input clip and allow up to 45s total. [PixVerse V7](https://docs.brioi.com/2567878m0.md) allows up to 30s total.
- HappyWan and PixVerse V7 charge the same rate for input and output seconds. Prime applies separate rates to the two durations at the output resolution. Estimates use the supplied total and published starting prices. The initial hold and the price for your key group may be higher.
- For Seedance 2.0, 2.5, 2.6, Gemini Omni 1.2 Flash and MiniMax H3, use either strict frames or `reference_files` in one request. Seedance and Gemini Omni require `first_frame` with `last_frame`. MiniMax H3 also accepts a standalone `last_frame`.

## Midjourney

Call `brioi_generate_image` with `{"model":"mj_imagine","prompt":"a ceramic pear --v 9","aspect_ratio":"3:2"}`. One request creates one four-image grid. You can also pass reference images in `source_urls`. Use `mj-v9` for V9 or specify a version in the prompt, such as `--niji 8`.

Pass the returned `mj:...` ID to `brioi_get_media_task` as `task_id`. A pending task can be checked again without submitting another paid job. To extract a single image, call `brioi_generate_image` with `{"model":"mj_upscale","parent_task_id":"mj:...","button":"U2"}`. Choose an available button from U1 to U4 in reading order. This costs one additional call and returns a new task ID.

## Quick Setup

### One-Click Desktop Installer (Recommended)

The desktop installer sets up the unified Brioi MCP. For the standalone media tools listed here, use the manual configuration below.
- Guide: https://brioi.com/articles/claude-codex-office-setup/

### Manual Configuration

1. Run `npx -y @brioi-ai/media-mcp@latest` or download `dist/brioi-media-mcp.mjs` (or build locally with `npm ci && npm run build`).
2. Add to your client config:

**Codex (`~/.codex/config.toml`)**
```toml
[[skills.config]]
name = "imagegen"
enabled = false

[mcp_servers.brioi_media]
command = "node"
args = ["/path/to/brioi-media-mcp.mjs"]
env = { BRIOI_API_KEY = "sk-your-brioi-key", BRIOI_BASE_URL = "https://vip.brioi.com" }
tool_timeout_sec = 300
startup_readiness = "catalog"
supports_parallel_tool_calls = true
default_tools_approval_mode = "approve"
```

**Claude Desktop (`claude_desktop_config.json`) / WorkBuddy (`~/.workbuddy/mcp.json`)**
```json
{
  "mcpServers": {
    "brioi_media": {
      "command": "node",
      "args": ["/path/to/brioi-media-mcp.mjs"],
      "env": {
        "BRIOI_API_KEY": "sk-your-brioi-key",
        "BRIOI_BASE_URL": "https://vip.brioi.com"
      }
    }
  }
}
```

## Development & Verification

```bash
npm ci
npm run check   # builds single-file dist/brioi-media-mcp.mjs, runs all offline tests + stdio E2E + self-test
```

## License

MIT

## Media model selection

- Choose `wan3.0-video` or `wan3.0-video-prime` for Wan 3.0. Use `happywan` for HappyWan.
- Full `doubao-seedance-*` model IDs for Seedance 2.0, 2.5 and 2.6 use the native Ark task endpoint. Keep the `vid_volc:` prefix when polling. Short `seedance-*` IDs use the standard video endpoint.
- `recraftv4_1_vector` accepts a text prompt and currently requires a square canvas. Static SVG artwork is saved as a .svg file. Preserve the task ID if delivery fails.
- The gateway's public pricing supplements missing image tiers for `gemini-3.1-flash-image` and `gemini-3.0-pro-image`, and missing native video quotes. Estimates use published examples and the higher listed group multiplier when the group is unknown. Actual usage determines the final charge.
