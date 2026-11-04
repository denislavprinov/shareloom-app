// The visual harness's build: the real views and styles, with the modules that need Tauri or Firebase redirected to
// `src/test/harness/stubs/`. It writes outside the repo; serve it with `vite preview --config vite.harness.config.ts`.
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const repo = dirname(fileURLToPath(import.meta.url))
const stubs = join(repo, 'src/test/harness/stubs')

const PACKAGES: Record<string, string> = {
  'firebase/auth': 'firebase-auth.ts',
  '@tauri-apps/api/app': 'tauri-app.ts',
}
const SOURCES: Record<string, string> = {
  'src/lib/firebase': 'lib-firebase.ts',
  'src/update/updater': 'updater.ts',
  'src/data/users': 'data-users.ts',
  'src/data/acl': 'data-acl.ts',
  'src/data/looms': 'data-looms.ts',
  'src/data/requests': 'data-requests.ts',
  'src/data/configs': 'data-configs.ts',
  'src/data/machines': 'data-machines.ts',
  'src/data/members': 'data-members.ts',
  'src/data/presence': 'data-presence.ts',
  'src/data/usage': 'data-usage.ts',
}

function harnessStubs(): Plugin {
  return {
    name: 'shareloom-harness-stubs',
    enforce: 'pre',
    resolveId(id, importer) {
      if (Object.hasOwn(PACKAGES, id)) return join(stubs, PACKAGES[id])
      if (!id.startsWith('.') || !importer) return null
      const from = relative(repo, resolve(dirname(importer), id)).replace(/\.tsx?$/, '')
      return Object.hasOwn(SOURCES, from) ? join(stubs, SOURCES[from]) : null
    },
  }
}

export default defineConfig({
  root: join(repo, 'harness'),
  plugins: [harnessStubs(), react()],
  clearScreen: false,
  logLevel: 'warn',
  build: {
    outDir: join(tmpdir(), 'shareloom-harness'),
    emptyOutDir: true,    // an outDir outside the root isn't emptied otherwise
    chunkSizeWarningLimit: 4096,
    assetsInlineLimit: 0,  // as in vite.config.ts: `font-src 'self'` refuses a font inlined as data:
  },
})
