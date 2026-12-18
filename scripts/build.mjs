import { chmodSync, mkdirSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const entry = resolve(root, 'src/index.mjs')
const outfile = resolve(root, 'dist/brioi-media-mcp.mjs')

mkdirSync(dirname(outfile), { recursive: true })

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  minify: true,
  legalComments: 'eof',
  banner: {
    js: [
      'import { createRequire as __brioiCreateRequire } from "node:module";',
      'const require = __brioiCreateRequire(import.meta.url);',
    ].join('\n'),
  },
})

chmodSync(outfile, 0o755)
const sizeKb = (statSync(outfile).size / 1024).toFixed(1)
console.log(`[build] dist/brioi-media-mcp.mjs (${sizeKb} KB)`)
