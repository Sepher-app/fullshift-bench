// T3 Code 0.1.17. It starts the installed Claude Code, so it is on the plan.
// A small driver in the box runs its server and its threads; this file only says how to talk to the driver.

// The Claude Code package of the claude-code connector. This file is mounted alone in the box,
// where that file is missing; packages are only read on the host.
let packages = [];
try {
  const claude = (await import('./claude-code.mjs')).default;
  packages = claude.packages.filter((p) => p.startsWith('@anthropic-ai/claude-code'));
} catch {
  packages = [];
}

const base = 'https://github.com/pingdotgg/t3code/releases/download/v0.1.17/';

export default {
  name: 't3-code',
  pays: 'plan',
  packages,
  downloads: [
    {
      into: '/opt/t3',
      strip: 1,
      x64: { url: `${base}t3-0.1.17-linux-x64.tar.gz`, sha256: 'bf4f5fb427ccc44d980f67884252febc8f34f5902ac07734c1cac2b2b33f332e' },
      arm64: { url: `${base}t3-0.1.17-linux-arm64.tar.gz`, sha256: '16e3f22dcad0a3263d8c8908961ab085a7ccdfcbc69abd9400f262a7def0f931' },
    },
  ],
  driver: '../drivers/t3-code.mjs',
  start({ request }) {
    return {
      program: 'node',
      args: ['/fullshift/driver.mjs'],
      input: JSON.stringify(request) + '\n',
      env: { DO_NOT_TRACK: '1', T3CODE_TELEMETRY_ENABLED: 'false' },
      read(line) {
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          return null;
        }
        if (!m || typeof m !== 'object') return null;
        if (m.type === 'question') return { question: String(m.text) };
        if (m.type === 'finished') return { finished: true };
        if (m.type === 'crashed') return { crashed: true };
        return null;
      },
      answer(text) {
        return JSON.stringify(text) + '\n';
      },
    };
  },
  version: {
    program: '/opt/t3/t3',
    args: ['--version'],
    read(output) {
      const m = /t3 v(\S+)/.exec(String(output));
      return m ? m[1] : null;
    },
  },
};
