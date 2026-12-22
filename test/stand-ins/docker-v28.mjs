// A stand-in for a new enough `docker` program: it logs every call and answers `version` with 28.
// Its folder comes from FAKE_DOCKER_DIR.
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
fs.appendFileSync(path.join(process.env.FAKE_DOCKER_DIR, 'log.jsonl'), `${JSON.stringify({ argv })}\n`);
if (argv[0] === 'version') console.log('28.1.0');
process.exit(0);
