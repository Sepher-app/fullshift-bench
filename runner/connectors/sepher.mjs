// Sepher 0.5.3, the seventh tool. It starts the installed Claude Code, so it is on the plan.
// Its program comes from its maker with a key (the product), not from a public download.
// A small driver in the box runs its engine and its goal; this file only says how to talk to the driver.

// The Claude Code package of the claude-code connector. This file is mounted alone in the box,
// where that file is missing; packages are only read on the host.
let packages = [];
try {
  const claude = (await import('./claude-code.mjs')).default;
  packages = claude.packages.filter((p) => p.startsWith('@anthropic-ai/claude-code'));
} catch {
  packages = [];
}

export default {
  name: 'sepher',
  pays: 'plan',
  packages,
  hosts: ['cloud.sepher.app'],
  product: {
    key: 'SEPHER_KEY',
    keyPattern: '^bk_[0-9a-f]{64}$',
    url: 'https://cloud.sepher.app/v1/feed/',
    x64: 'sepher-linux-x64.tar.gz',
    arm64: 'sepher-linux-arm64.tar.gz',
    version: '0.5.3',
    into: '/opt/sepher',
  },
  driver: '../drivers/sepher.mjs',
  start({ request }) {
    return {
      program: 'node',
      args: ['/fullshift/driver.mjs'],
      input: JSON.stringify(request) + '\n',
      env: {},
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
    program: '/opt/sepher/sepher',
    args: ['--version'],
    read(output) {
      const m = /(\d+\.\d+\.\d+\S*)/.exec(String(output));
      return m ? m[1] : null;
    },
  },
};
