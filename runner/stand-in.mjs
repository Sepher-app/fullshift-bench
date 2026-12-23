// The parts of a stand-in round: one tool that finishes the sample job and a reviewer that costs nothing.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const toolFile = join(dirname(fileURLToPath(import.meta.url)), 'stand-in-tool.mjs');

export function standInRound() {
  return {
    connectorOf: () => toolFile,
    reviewer: async () => ({ verdict: 'merge', reason: 'This is a stand-in review: nothing was looked at.' }),
    standIn: true,
    toolLabel: (name) => `stand-in ${name}`,
  };
}
