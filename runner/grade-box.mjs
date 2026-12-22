// Runs inside the grader's container: grades points 1 to 3 of the tool's folder against the
// job folder (the only place hidden/ ever is) and writes the points as JSON.
// Arguments: job folder, tool folder, scratch folder, file to write.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gradeTests } from './grade.mjs';

const [jobFolder, toolFolder, scratch, outFile] = process.argv.slice(2);
const limit = Number(process.env.FULLSHIFT_TEST_LIMIT_MS);

const points = await gradeTests({
  job: jobFolder,
  folder: toolFolder,
  env: { ...process.env },
  workDir: join(scratch, 'work'),
  ...(Number.isFinite(limit) && limit > 0 ? { testLimitMs: limit } : {}),
});
writeFileSync(outFile, JSON.stringify(points));
process.exit(0);
