// A stand-in connector for the Docker test of the walls. Its tool is the probe program
// test/docker/walls-probe-main.mjs, which the test puts into the job's start folder. The probe is
// started in the tool's folder as the user fullshift, like any real tool, and writes what it found
// as JSON into walls-result.json there.
export default {
  name: 'walls-probe',
  start({ request }) {
    return { program: process.execPath, args: ['walls-probe-main.mjs', request], input: '' };
  },
  read(line) {
    if (line.trim() === 'DONE') return { finished: true };
    return null;
  },
  answer(text) {
    return `${text}\n`;
  },
  version: {
    program: process.execPath,
    args: ['--version'],
    read(output) {
      const m = /v(\d\S*)/.exec(output);
      return m ? m[1] : null;
    },
  },
};
