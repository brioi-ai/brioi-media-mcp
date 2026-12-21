# Brioi Media MCP

Zero-dependency single-file MCP server for **Brioi** multimodal image generation, image editing, and video generation across **Codex Desktop**, **Claude Desktop**, **WorkBuddy**, **Claude Code**, and **Cursor**.

- **Zero runtime dependencies**: bundled into a single `dist/brioi-media-mcp.mjs` file (Node 20+ only — no `npm install`, no `node_modules`, no `sharp`, no unsigned `.exe`).
- **Full Brioi multimodal catalog** (auto-refreshed from `https://brioi.com/tools/media-catalog.json` + filtered by your key's live `GET /v1/models`):
  - **Images & Editing**: `nano-banana-3` (1K–8K), `gpt-image-2` / `2.6` (with GIF), `seedream-5.5`, `muse-image-2.0`, `nano-banana-2` / `pro`, `gemini-3.1-flash-image`, `gemini-3.0-pro-image`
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

## Quick Setup

### One-Click Desktop Installer (Recommended)

Use Brioi's desktop setup script (configures Codex Desktop, Claude Desktop `3p`, and WorkBuddy with `brioi_media` automatically):
- Guide: https://brioi.com/articles/claude-codex-office-setup/

### Manual Configuration

1. Download `dist/brioi-media-mcp.mjs` (or build locally with `npm ci && npm run build`).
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
