import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pretend-program.mjs');

export default {
  name: 'stand-in',
  start({ request }) {
    return { program: process.execPath, args: [tool], input: `${request}\n` };
  },
  read(line) {
    if (line.startsWith('ASK ')) return { question: line.slice(4) };
    if (line.trim() === 'DONE') return { finished: true };
    return null;
  },
  answer(text) {
    return `${text}\n`;
  },
  version: {
    program: process.execPath,
    args: [tool, '--version'],
    read(output) {
      const m = /stand-in (\S+)/.exec(output);
      return m ? m[1] : null;
    },
  },
};
