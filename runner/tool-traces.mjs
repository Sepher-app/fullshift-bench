// The one list of every tool of the round and what each leaves behind.

export const names = [
  'Claude Code', 'claude-code', 'claude_code', 'ClaudeCode',
  'Sepher',
  'T3 Code', 't3-code', 't3_code', 't3code', 'T3Code',
  'Agent Orchestrator', 'agent-orchestrator', 'agent_orchestrator', 'AgentOrchestrator',
  'OpenCode', 'open-code', 'opencode',
  'Cline',
  'pi-coding-agent',
];

// Matched only as a whole word, with this exact case, so math.pi and PI stay.
export const caseSensitiveNames = ['Pi'];

export const folders = [
  '.claude', '.sepher', '.board', '.board-scratch', '.opencode', '.pi', '.cline',
  '.t3', '.t3code', '.agent-orchestrator',
];

export const files = [
  'CLAUDE.local.md', 'opencode.json', '.clinerules', '.mcp.json',
];

// Case-insensitive patterns; a line holding one of these is dropped.
const toolPattern = names
  .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');
export const lines = [
  new RegExp(`generated\\s+(with|by)\\b.*(${toolPattern}|\\bPi\\b|claude)`, 'i'),
  /^\s*co-authored-by:/i,
  /generated\s+(with|by)/i,
];

const nameRegex = new RegExp(
  [...names].sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|'),
  'gi',
);
const piRegex = /(?<![\w.])Pi(?![\w])/g;

export function scrubText(text) {
  const kept = String(text)
    .split('\n')
    .filter((line) => !lines.some((re) => re.test(line)));
  return kept
    .join('\n')
    .replace(nameRegex, '[tool]')
    .replace(piRegex, '[tool]');
}

export function isTrace(relPath) {
  const p = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const parts = p.split('/');
  return parts.some((part) => folders.includes(part) || files.includes(part));
}
