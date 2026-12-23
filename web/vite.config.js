import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

// The Bot views take DSH's interface primitives from one module; this shell does not load
// DSH's interface, so app/ui's own module stands in for that one. Bare packages imported
// by ../ds-bot/src/client/ and ../app/ui/src/ resolve from web/node_modules so CI builds
// without installing app/ or ds-bot/.
const primitives = fileURLToPath(new URL('../app/ui/src/primitives.js', import.meta.url))
const lazySettingsEntry = fileURLToPath(new URL('../app/ui/src/settings-entry-lazy.js', import.meta.url))
const lazySettingsPages = fileURLToPath(new URL('../app/ui/src/settings-pages-lazy.js', import.meta.url))
const primitivesPackage = '@deepseek-ai/dsh-client-ui-primitives'
const webResolved = new Map([
  ['@deepseek-ai/dsh-llm/assistant-stream', fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))],
  ['@deepseek-ai/dsh-util-values', fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))],
  ['@deepseek-ai/dsh-client-ui-primitives/src/markdown/cjkFriendlyStrong.ts', fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-client-ui-primitives/src/markdown/cjkFriendlyStrong.ts'))],
  ['@xterm/addon-fit', fileURLToPath(import.meta.resolve('@xterm/addon-fit'))],
  ['@xterm/xterm', fileURLToPath(import.meta.resolve('@xterm/xterm'))],
  ['@xterm/xterm/css/xterm.css', fileURLToPath(import.meta.resolve('@xterm/xterm/css/xterm.css'))],
  ['qrcode-generator', fileURLToPath(import.meta.resolve('qrcode-generator'))],
  ['@dagrejs/dagre', fileURLToPath(import.meta.resolve('@dagrejs/dagre'))],
  ['jsonrepair', fileURLToPath(import.meta.resolve('jsonrepair'))],
  ['@xyflow/react', fileURLToPath(import.meta.resolve('@xyflow/react'))],
  ['mafs', fileURLToPath(import.meta.resolve('mafs'))],
  ['maplibre-gl', fileURLToPath(import.meta.resolve('maplibre-gl'))],
  ['@lininn/ds-bot/deep-view/fence-languages', fileURLToPath(new URL('../ds-bot/src/deep-view/fence-languages.js', import.meta.url))],
  ['@lininn/ds-bot/deep-view/react', fileURLToPath(new URL('../ds-bot/src/deep-view/react.js', import.meta.url))],
])

const ownPrimitives = {
  name: 'ds-bot-primitives',
  enforce: 'pre',
  resolveId(source, importer) {
    const norm = source.replaceAll('\\', '/')
    const fromClient = importer?.replaceAll('\\', '/').includes('/ds-bot/src/client/')
    if ((norm === './dsh-primitives.js' && fromClient)
      || norm.endsWith('/ds-bot/src/client/dsh-primitives.js')
      || (norm === primitivesPackage && fromClient)) return primitives
    if ((norm === './settings-entry.js' && fromClient)
      || norm.endsWith('/ds-bot/src/client/settings-entry.js')) return lazySettingsEntry
    if ((norm === './settings-pages.js' && fromClient)
      || norm.endsWith('/ds-bot/src/client/settings-pages.js')) return lazySettingsPages
    return webResolved.get(source) ?? null
  },
}

// The relay serves the build from a versioned subdirectory (/web-dist/<version>/), so asset
// paths stay relative. React and the deep-view runtime deps are deduped because the reused client modules live
// outside web/: they import these packages, but their own folders have no node_modules in a CI
// checkout that installed only web/, so the copies installed here are the ones to resolve.
export default defineConfig({
  base: './',
  plugins: [ownPrimitives],
  resolve: {
    alias: {
      '@xterm/xterm/css/xterm.css': fileURLToPath(import.meta.resolve('@xterm/xterm/css/xterm.css')),
    },
    dedupe: ['@dagrejs/dagre', '@xyflow/react', 'jsonrepair', 'mafs', 'maplibre-gl', 'qrcode-generator', 'react', 'react-dom', 'react-markdown', 'remark-gfm', 'remark-math', 'highlight.js', 'hast-util-to-jsx-runtime', 'html-url-attributes', 'katex', 'micromark', 'micromark-core-commonmark', 'micromark-util-character', 'micromark-util-classify-character', 'micromark-util-symbol', 'remark-parse', 'remark-rehype', 'unified', 'unist-util-visit', 'vfile'],
  },
  // The reused sources are in ../app and ../ds-bot; the dev server must read them.
  server: { fs: { allow: ['..'] } },
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 2048 },
})
