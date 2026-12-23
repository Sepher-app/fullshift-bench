// A stand-in connector with settings files. Its program is the box stand-in; when the request
// says "missing" its program is one that is not on the computer at all.
import { fileURLToPath } from 'node:url';

const boxTool = fileURLToPath(new URL('./box-tool.mjs', import.meta.url));

export default {
  name: 'files-stand-in',
  start({ request }) {
    if (request.trim() === 'missing') return { program: 'fullshift-no-such-tool-program', args: [], input: `${request}\n` };
    return { program: process.execPath, args: [boxTool, 'run'], input: `${request}\n` };
  },
  read(line) {
    return line.trim() === 'DONE' ? { finished: true } : null;
  },
  answer(text) {
    return `${text}\n`;
  },
  files(env) {
    return { '.files-tool/settings.json': JSON.stringify({ baseUrl: env.ANTHROPIC_BASE_URL, token: env.ANTHROPIC_API_KEY }) };
  },
};
