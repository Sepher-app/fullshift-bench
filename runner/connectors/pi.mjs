// The installed Pi (@earendil-works/pi-coding-agent) in RPC mode, with its settings as shipped.
// Speaks as the package's docs/rpc.md, rpc-commands.md, json.md and rpc-extension-ui.md say.

const line = (o) => JSON.stringify(o) + '\n';

// Dialog methods wait for an answer; the others are fire-and-forget.
const DIALOGS = new Set(['select', 'confirm', 'input', 'editor']);

const textOf = (message) =>
  Array.isArray(message?.content)
    ? message.content
        .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text)
        .join('')
    : typeof message?.content === 'string'
      ? message.content
      : '';

export default {
  name: 'pi',
  pays: 'key', // plan only for a tool that starts the unchanged Claude Code
  packages: ['@earendil-works/pi-coding-agent@1.11.0'],
  files(env = {}) {
    const baseUrl = env.ANTHROPIC_BASE_URL;
    const anthropic = baseUrl ? { baseUrl } : {};
    return { '.pi/agent/models.json': JSON.stringify({ providers: { anthropic } }, null, 2) + '\n' };
  },
  start({ request, env = {} }) {
    // kept for this run only
    let lastText = '';
    let waiting = null; // the dialog request that waits for its response
    let failed = false;
    const args = ['--mode', 'rpc', '--no-session'];
    if (env.ANTHROPIC_MODEL) args.push('--model', env.ANTHROPIC_MODEL);
    return {
      program: 'pi',
      args,
      input: line({ type: 'prompt', message: request }),
      env: { PI_OFFLINE: '1' },
      read(raw) {
        let m;
        try {
          m = JSON.parse(raw);
        } catch {
          return null;
        }
        if (!m || typeof m !== 'object') return null;
        if (m.type === 'message_end' && m.message?.role === 'assistant') {
          lastText = textOf(m.message);
          return null;
        }
        // A refused prompt is answered at once and no agent_settled follows.
        if (m.type === 'response' && m.command === 'prompt' && m.success === false) return { crashed: true };
        if (m.type === 'auto_retry_end' && m.success === false) {
          failed = true;
          return null;
        }
        if (m.type === 'extension_ui_request' && DIALOGS.has(m.method)) {
          waiting = m;
          return { question: String(m.title ?? m.message ?? m.method) };
        }
        if (m.type === 'agent_settled') {
          if (failed) return { crashed: true };
          const text = lastText;
          lastText = '';
          return text.trim().endsWith('?') ? { question: text } : { finished: true };
        }
        return null;
      },
      answer(text) {
        const ask = waiting;
        waiting = null;
        if (!ask) return line({ type: 'prompt', message: text });
        if (ask.method === 'select') {
          const first = Array.isArray(ask.options) ? ask.options[0] : undefined;
          const value = typeof first === 'string' ? first : first?.value ?? first?.label;
          return value === undefined
            ? line({ type: 'extension_ui_response', id: ask.id, cancelled: true })
            : line({ type: 'extension_ui_response', id: ask.id, value });
        }
        if (ask.method === 'confirm') return line({ type: 'extension_ui_response', id: ask.id, confirmed: true });
        return line({ type: 'extension_ui_response', id: ask.id, value: text });
      },
    };
  },
  version: {
    program: 'pi',
    args: ['--version'],
    read(output) {
      const match = String(output).match(/\d+\.\d+\.\d+\S*/);
      return match ? match[0] : null;
    },
  },
};
