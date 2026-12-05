#!/usr/bin/env node
'use strict';
// Fork maintenance: list what the fork changed against the upstream release tag, so the
// rebase hotspot table in LOCAL-MAINTENANCE.md need not be counted by hand.
//   node tools/fork-diff.js [--tag v2.7.0] [--modified|--added|--deleted] [--min-hunks N] [-- <path>...]
// Modified = a file upstream ships that the fork edited (these conflict on a rebase); added = fork-only
// (no conflicts, but must follow upstream API changes). Hunks are counted from a zero-context diff.
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..');
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });

function parse(argv) {
  const opts = { tag: '', kind: '', minHunks: 0, paths: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { opts.paths = argv.slice(i + 1); break; }
    else if (arg === '--tag') opts.tag = argv[++i] || '';
    else if (arg === '--modified') opts.kind = 'M';
    else if (arg === '--added') opts.kind = 'A';
    else if (arg === '--deleted') opts.kind = 'D';
    else if (arg === '--min-hunks') opts.minHunks = Number(argv[++i]) || 0;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else throw new Error(`Unknown option ${arg}`);
  }
  return opts;
}

function defaultTag() {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  return `v${pkg.clideckUpstreamVersion}`;
}

function hunkCounts(range, paths) {
  const counts = new Map();
  let file = null;
  const out = git('diff', '-U0', '--no-color', '--no-renames', range, ...(paths.length ? ['--', ...paths] : []));
  for (const line of out.split('\n')) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (head) { file = head[2]; counts.set(file, 0); }
    else if (file && line.startsWith('@@')) counts.set(file, counts.get(file) + 1);
  }
  return counts;
}

function rows(opts) {
  const range = `${opts.tag}..HEAD`;
  const tail = opts.paths.length ? ['--', ...opts.paths] : [];
  const status = new Map();
  for (const line of git('diff', '--name-status', '--no-renames', range, ...tail).split('\n').filter(Boolean)) {
    const [kind, path] = line.split('\t');
    status.set(path, kind[0]);
  }
  const numstat = new Map();
  for (const line of git('diff', '--numstat', '--no-renames', range, ...tail).split('\n').filter(Boolean)) {
    const [add, del, path] = line.split('\t');
    numstat.set(path, [add === '-' ? 0 : Number(add), del === '-' ? 0 : Number(del)]);
  }
  const hunks = hunkCounts(range, opts.paths);
  return [...status].map(([path, kind]) => {
    const [add, del] = numstat.get(path) || [0, 0];
    return { path, kind, add, del, hunks: hunks.get(path) || 0 };
  }).filter(row => (!opts.kind || row.kind === opts.kind) && row.hunks >= opts.minHunks)
    .sort((a, b) => (b.hunks - a.hunks) || a.path.localeCompare(b.path));
}

function main() {
  const opts = parse(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node tools/fork-diff.js [--tag vX.Y.Z] [--modified|--added|--deleted] [--min-hunks N] [-- <path>...]');
    return;
  }
  opts.tag = opts.tag || defaultTag();
  git('rev-parse', '--verify', `${opts.tag}^{commit}`);
  const list = rows(opts);
  console.log(`# ${list.length} files differ from ${opts.tag} (M modified upstream file, A fork-only, D deleted)`);
  console.log('kind\thunks\t+add\t-del\tpath');
  for (const row of list) console.log(`${row.kind}\t${row.hunks}\t${row.add}\t${row.del}\t${row.path}`);
}

try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
