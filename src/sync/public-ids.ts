import { publicModels } from './public-models.ts'

// Public built-in agent IDs from Magpie's agent definitions.
const agents = new Set([
  'other', 'agy', 'aionui', 'air', 'air-ide', 'alma', 'amp', 'ante', 'antigravity', 'aside', 'astrbot', 'atomcode',
  'avibe', 'bob', 'bub', 'catpaw', 'cc-haha', 'cherrystudio', 'cindy', 'claude', 'claude-desktop', 'claude-science', 'cline',
  'codebuddy', 'codex', 'commandcode', 'copilot', 'copilot-app', 'copilot-jetbrains', 'craft-agents', 'crush', 'curl', 'cursor',
  'cursor-local', 'deveco', 'devin', 'dim', 'dimcode', 'droid', 'ds-bot', 'dsh', 'empryo', 'feynman', 'flowdown',
  'fx', 'gemini', 'goose', 'grok', 'grok-app', 'hanako', 'hermes', 'hindsight', 'infinitary', 'jcode', 'kettu',
  'kigi', 'kimi', 'kimi-code-desktop', 'kirocrew', 'kun', 'liveagent', 'lobehub', 'lody', 'magpie', 'memory', 'mimocode',
  'minimax-code', 'miniq', 'morph', 'mothx', 'mu', 'muse', 'nanobot', 'newmax', 'nowledge-mem', 'obsidian', 'oi',
  'omo', 'omp', 'open-code-review', 'openbot', 'openchamber', 'openclaw', 'opencode', 'openmausbot', 'openpencil', 'orca', 'paimon',
  'paseo', 'pencil', 'penguin', 'pi', 'pi-desktop', 'popagent', 'prime-agent', 'proval', 'qoder', 'qoder-cn',
  'qwen', 'qwenpaw', 'raft', 'raycast', 'reasonix', 'shelley', 'snow', 'stepcode', 't3code', 'tinycast', 'tuanjie-cowork',
  'vibe', 'vscode', 'vscode-insiders', 'vscodium', 'workbuddy', 'workbuddy-ai', 'wox', 'zcode', 'zed', 'zoo-code',
])
const models = new Set(['other', ...publicModels])

export function isPublicAgent(value: unknown): value is string {
  return typeof value === 'string' && agents.has(value)
}

export function isPublicModel(value: unknown): value is string {
  return typeof value === 'string' && models.has(value)
}

function unqualified(value: unknown): string {
  return typeof value === 'string' ? value.slice(value.lastIndexOf('/') + 1) : ''
}

export function publicAgent(value: unknown): string {
  const id = unqualified(value)
  return isPublicAgent(id) ? id : 'other'
}

export function publicModel(value: unknown): string {
  const id = unqualified(value)
  return isPublicModel(id) ? id : 'other'
}
