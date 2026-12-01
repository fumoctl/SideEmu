import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_FILE = path.join(ROOT, '.cache', 'sidemu.test.cjs');

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });

await esbuild.build({
  entryPoints: [path.join(ROOT, 'src', 'test', 'sidemu.test.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: OUT_FILE,
  sourcemap: 'inline',
  logLevel: 'warning',
  alias: {
    vscode: path.join(ROOT, 'src', 'test', 'vscode-stub.ts'),
  },
});

await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['--test', OUT_FILE], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  child.on('error', reject);
  child.on('exit', (code) => {
    if (code === 0) {
      resolve(undefined);
    } else {
      process.exitCode = code ?? 1;
      reject(new Error(`Tests failed with exit code ${code ?? 'null'}`));
    }
  });
});
