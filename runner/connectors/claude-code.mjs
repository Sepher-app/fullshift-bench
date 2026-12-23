// The installed Claude Code, with its settings as shipped.
// It only says how to start, answer and read the version.

const userLine = (text) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n';

export default {
  name: 'claude-code',
  pays: 'plan', // plan only for a tool that starts the unchanged Claude Code
  packages: ['@anthropic-ai/claude-code@2.1.357'],
  start({ request }) {
    // the last assistant text of the current turn, kept for this run only
    let lastText = '';
    return {
      program: 'claude',
      args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions'],
      input: userLine(request),
      // the version of the image is the version of the whole run
      env: { DISABLE_AUTOUPDATER: '1' },
      read(line) {
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          return null;
        }
        if (!m || typeof m !== 'object') return null;
        if (m.type === 'assistant' && Array.isArray(m.message?.content)) {
          const text = m.message.content
            .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
            .map((c) => c.text)
            .join('');
          if (text) lastText = text;
          return null;
        }
        if (m.type === 'result') {
          const text = lastText;
          lastText = '';
          return text.trim().endsWith('?') ? { question: text } : { finished: true };
        }
        return null;
      },
      answer(text) {
        return userLine(text);
      },
    };
  },
  version: {
    program: 'claude',
    args: ['--version'],
    read(output) {
      const first = String(output).trim().split(/\s+/)[0];
      return first || null;
    },
  },
};
