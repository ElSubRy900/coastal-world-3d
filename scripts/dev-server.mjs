#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const viteBin = path.join(ROOT, 'node_modules', '.bin', 'vite');

if (fs.existsSync(viteBin)) {
  const res = spawnSync(viteBin, process.argv.slice(2), { cwd: ROOT, stdio: 'inherit' });
  process.exit(res.status ?? 0);
}

spawnSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
const preview = spawnSync('node', ['scripts/preview-server.mjs'], {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, PORT: process.env.PORT || '5173' },
});
process.exit(preview.status ?? 0);
