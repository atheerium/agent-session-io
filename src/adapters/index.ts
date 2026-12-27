import type { Adapter } from '../types.js'
import claudeCode from './claude-code.js'
import codex from './codex.js'
import opencode from './opencode.js'
import geminiCli from './gemini-cli.js'
import pi from './pi.js'

export const adapters: Adapter[] = [claudeCode, codex, opencode, geminiCli, pi]

export function getAdapter(id: string): Adapter | undefined {
  return adapters.find((adapter) => adapter.id === id)
}

export {
  claudeCode,
  codex,
  opencode,
  geminiCli,
  pi,
}
