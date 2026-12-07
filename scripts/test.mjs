#!/usr/bin/env node
// Discovers the TypeScript fixture tests and runs them with the Node.js test
// runner. Passing file paths runs only those files, matching `node --test`.
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const roots = ['apps', 'packages', 'scripts'];
const files = [];

function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'coverage') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (/\.test\.(?:ts|mjs)$/.test(entry.name)) files.push(relative(root, path));
  }
}

for (const name of roots) walk(resolve(root, name));
files.sort();

const args = process.argv.slice(2);
const flags = args.filter(value => value.startsWith('-'));
const requested = args.filter(value => !value.startsWith('-'));
const selected = requested.length ? requested : files;
const child = spawn(process.execPath, ['--test', ...flags, ...selected], { cwd: root, stdio: 'inherit' });
child.on('error', error => {
  console.error(error);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
