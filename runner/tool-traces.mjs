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

// Case-insensitive patterns. A line is dropped only when it is nothing but an
// attribution: a comment or a trailer. A line of code is never dropped; in it
// only the tool's name is replaced.
const COMMENT_START = '(?:\\/\\/+|#+|\\/\\*+|\\*+|<!--|--|;+|>+)?';
export const lines = [
  // a co-author trailer, bare or as a comment
  new RegExp(`^\\s*${COMMENT_START}\\s*co-authored-by:`, 'i'),
  // "Generated with ...": nothing before it but a comment mark, emoji or markdown marks
  new RegExp(`^\\s*${COMMENT_START}[\\s*_\\[\\p{Extended_Pictographic}\\uFE0F]*generated\\s+(?:with|by)\\b`, 'iu'),
];

const nameRegex = new RegExp(
  [...names].sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|'),
  'gi',
);
const piRegex = /(?<![\w.])Pi(?![\w])/g;

const replaceNames = (s) => s.replace(nameRegex, '[tool]').replace(piRegex, '[tool]');

// An attribution line names a tool and has no code after a closing comment mark.
function isAttribution(line) {
  if (lines[0].test(line)) return true;
  if (!lines[1].test(line)) return false;
  if (/(?:\*\/|-->)\s*[^\s*/]/.test(line)) return false;
  return replaceNames(line) !== line || /claude/i.test(line);
}

export function scrubText(text) {
  return String(text)
    .split('\n')
    .filter((line) => !isAttribution(line))
    .map(replaceNames)
    .join('\n');
}

export function isTrace(relPath) {
  const p = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const parts = p.split('/');
  return parts.some((part) => folders.includes(part) || files.includes(part));
}
