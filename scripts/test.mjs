// Runs vitest from a working directory with an uppercase drive letter. Windows shells can
// start in "c:" instead of "C:", and vitest then loads itself twice, once per spelling, and
// every test file fails with "Cannot read properties of undefined (reading 'config')".
// Vitest has already loaded by the time it reads its config, so this can't be fixed there.
import { spawnSync } from 'node:child_process';

const cwd = process.cwd().replace(/^[a-z]:/, drive => drive.toUpperCase());
const { status, error } = spawnSync(
  process.execPath,
  ['node_modules/vitest/vitest.mjs', 'run', ...process.argv.slice(2)],
  { cwd, stdio: 'inherit' },
);
if (error) throw error;
process.exit(status ?? 1);
