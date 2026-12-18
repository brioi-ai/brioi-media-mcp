#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { loadApiKey, getBaseUrl } from './brioi-client.mjs'
import { getBundledCatalog } from './catalog.mjs'
import { GALLERY_RESOURCE_URI } from './gallery.mjs'
import { ensureMediaDir, getMediaDir } from './media-store.mjs'
import { createBrioiMediaServer, SERVER_NAME, SERVER_VERSION } from './server.mjs'

async function runSelfTest() {
  const catalog = getBundledCatalog()
  const imageCount = catalog.models.filter((m) => m.kind === 'image').length
  const videoCount = catalog.models.filter((m) => m.kind === 'video').length
  const mediaDir = await ensureMediaDir(getMediaDir())
  const hasKey = Boolean(loadApiKey())
  const server = createBrioiMediaServer({ apiKey: hasKey ? loadApiKey() : '' })
  const report = {
    ok: true,
    name: SERVER_NAME,
    version: SERVER_VERSION,
    node: process.version,
    platform: process.platform,
    baseUrl: getBaseUrl(),
    mediaDir,
    hasApiKey: hasKey,
    bundledModels: { image: imageCount, video: videoCount, total: catalog.models.length },
    galleryResource: GALLERY_RESOURCE_URI,
    tools: [
      'brioi_list_media_models',
      'brioi_generate_image',
      'brioi_generate_video',
      'brioi_get_media_task',
      'brioi_open_media',
    ],
  }
  await server.close().catch(() => {})
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write(`${SERVER_NAME} ${SERVER_VERSION}\n`)
    return
  }
  if (argv.includes('--self-test') || argv.includes('--check')) {
    await runSelfTest()
    return
  }
  const server = createBrioiMediaServer()
  const transport = new StdioServerTransport()
  await server.connect(transport)
}

main().catch((err) => {
  process.stderr.write(`[brioi-media-mcp] fatal: ${err?.stack || err}\n`)
  process.exit(1)
})
