// The installed Cline (cline@3.0.77) in its JSON mode, with its default mode, which works alone and asks nothing.
// --json refuses a prompt on stdin in this version, so the request is the last argument.

export default {
  name: 'cline',
  pays: 'key', // plan only for a tool that starts the unchanged Claude Code
  packages: ['cline@3.0.77'],
  files(env = {}) {
    const baseUrl = env.ANTHROPIC_BASE_URL;
    const settings = {
      provider: 'anthropic',
      apiKey: env.ANTHROPIC_API_KEY,
      model: env.ANTHROPIC_MODEL,
      ...(baseUrl ? { baseUrl: baseUrl + '/v1' } : {}),
    };
    const file = {
      version: 1,
      lastUsedProvider: 'anthropic',
      modes: {},
      providers: { anthropic: { settings, updatedAt: new Date().toISOString(), tokenSource: 'manual' } },
    };
    return { '.cline/data/settings/providers.json': JSON.stringify(file, null, 2) + '\n' };
  },
  start({ request, env = {} }) {
    const args = ['--json', '-P', 'anthropic'];
    if (env.ANTHROPIC_MODEL) args.push('-m', env.ANTHROPIC_MODEL);
    // '--' ends the options, so a request that begins with a dash is still the prompt.
    args.push('--', request);
    return {
      program: 'cline',
      args,
      input: '',
      closeInput: true,
      env: { CLINE_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1', CLINE_TRUST_WORKSPACE: '1' },
      read(raw) {
        let m;
        try {
          m = JSON.parse(raw);
        } catch {
          return null;
        }
        if (!m || typeof m !== 'object') return null;
        if (m.type === 'error') return { crashed: true };
        if (m.type === 'run_result') return m.finishReason === 'error' ? { crashed: true } : { finished: true };
        return null;
      },
    };
  },
  version: {
    program: 'cline',
    args: ['--version'],
    read(output) {
      const match = String(output).match(/\d+\.\d+\.\d+\S*/);
      return match ? match[0] : null;
    },
  },
};
