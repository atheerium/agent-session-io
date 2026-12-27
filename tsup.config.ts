import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    cli: 'src/cli.ts',
    'claude-code': 'src/adapters/claude-code.ts',
    codex: 'src/adapters/codex.ts',
    opencode: 'src/adapters/opencode.ts',
    'gemini-cli': 'src/adapters/gemini-cli.ts',
    pi: 'src/adapters/pi.ts',
  },
  format: ['esm'],
  dts: true,
  clean: true,
  target: 'node20',
  sourcemap: false,
  splitting: false,
})
