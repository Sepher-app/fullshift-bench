// Agent Orchestrator 0.16.2. It runs Claude through a copy of its own, so it pays by key.
// A small driver in the box runs its server and its tasks; this file only says how to talk to the driver.

// The Claude Code package of the claude-code connector. This file is mounted alone in the box,
// where that file is missing; packages are only read on the host.
let packages = [];
try {
  const claude = (await import('./claude-code.mjs')).default;
  packages = claude.packages.filter((p) => p.startsWith('@anthropic-ai/claude-code'));
} catch {
  packages = [];
}

const base = 'https://github.com/OrchestratorInc/agent-orchestrator/releases/download/v0.16.2/';

export default {
  name: 'agent-orchestrator',
  pays: 'key',
  packages,
  downloads: [
    {
      into: '/opt/ao',
      strip: 0,
      x64: { url: `${base}ao-host-linux-x64.tar.gz`, sha256: 'b1cc78f9f191b2f40e95f11945d3679fb8e4aa6a9519d52898c9a2ae928b1888' },
      arm64: { url: `${base}ao-host-linux-arm64.tar.gz`, sha256: 'f1e830a1ca19e8faa8e2f10c9b0d77bbc6c9ad7fce19e3dfac0c582762f74ef8' },
    },
  ],
  driver: '../drivers/agent-orchestrator.mjs',
  start({ request }) {
    return {
      program: 'node',
      args: ['/fullshift/driver.mjs'],
      input: JSON.stringify(request) + '\n',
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
    program: '/opt/ao/resources/daemon/ao',
    args: ['--version'],
    read(output) {
      const m = /ao version (\S+)/.exec(String(output));
      return m ? m[1] : null;
    },
  },
};
