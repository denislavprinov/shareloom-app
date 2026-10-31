import { defineConfig, mergeConfig } from 'vitest/config'
import viteConfig from './vite.config.ts'

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      projects: [
        {
          extends: true,
          test: {
            name: 'unit',
            environment: 'jsdom',
            include: ['src/**/*.test.{ts,tsx}', 'scripts/**/*.test.ts', 'scripts/release/**/*.test.mjs'],
            exclude: ['src/**/*.emu.test.ts', 'src/**/*.integration.test.ts'],
            setupFiles: ['src/test/setup.ts'],
          },
        },
        {
          extends: true,
          test: {
            name: 'emulator',
            environment: 'node',
            include: ['firebase/tests/**/*.test.ts', 'src/**/*.emu.test.ts'],
            fileParallelism: false,
            testTimeout: 20_000,
            hookTimeout: 30_000,
          },
        },
        {
          extends: true,
          test: {
            name: 'flow',
            environment: 'node',
            include: ['src/**/*.integration.test.ts'],
            env: { VITE_USE_EMULATORS: '1' },
            fileParallelism: false,
            testTimeout: 30_000,
          },
        },
      ],
    },
  }),
)
