// The installed OpenCode (@opencode/cli) in its one-shot "run" mode, with its settings written for this run.
// It ends after each turn, so an answer to a question is a second start with --session.

export default {
  name: 'opencode',
  pays: 'key', // plan only for a tool that starts the unchanged Claude Code
  packages: ['@opencode/cli@2.6.7'],
  files(env = {}) {
    const base = String(env.ANTHROPIC_BASE_URL ?? '').replace(/\/+$/, '');
    const settings = { update: 'disable', share: 'disabled', providers: { anthropic: { settings: {} } } };
    if (base) settings.providers.anthropic.settings.baseURL = `${base}/v1`;
    return { '.config/opencode/opencode.json': JSON.stringify(settings, null, 2) + '\n' };
  },
  start({ request, env = {} }) {
    // kept for this run only
    let sessionID = '';
    let lastText = '';
    const args = ['run', '--standalone', '--auto', '--format', 'json'];
    if (env.ANTHROPIC_MODEL) args.push('-m', `anthropic/${env.ANTHROPIC_MODEL}`);
    return {
      program: 'opencode',
      args,
      input: request,
      closeInput: true,
      read(raw) {
        let m;
        try {
          m = JSON.parse(raw);
        } catch {
          return null;
        }
        if (!m || typeof m !== 'object') return null;
        if (typeof m.sessionID === 'string' && m.sessionID) sessionID = m.sessionID;
        if (m.type === 'text' && typeof m.part?.text === 'string') {
          lastText = m.part.text;
          return null;
        }
        if (m.type === 'error') return { crashed: true };
        if (m.type === 'step_finish' && m.part?.reason === 'stop') {
          const text = lastText;
          lastText = '';
          return text.trim().endsWith('?') ? { question: text } : { finished: true };
        }
        return null;
      },
      restart(answer) {
        return { program: 'opencode', args: [...args, '--session', sessionID], input: answer };
      },
    };
  },
  version: {
    program: 'opencode',
    args: ['--version'],
    read(output) {
      const match = String(output).match(/\d+\.\d+\.\d+\S*/);
      return match ? match[0] : null;
    },
  },
};
