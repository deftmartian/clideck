// Runs every fake-DOM integration suite (test-ui/*-it.mjs) in its own process; they share globals.
// Real-browser suites (*-browser.mjs) have their own npm scripts.
// Suites run in parallel (a pool sized to the machine, CLIDECK_UI_JOBS to override) with their output buffered and
// printed in suite order. Each gets a scrubbed environment: a temporary HOME, a plain shell, and none of the
// CLIDECK_* variables that would point it at a running engine.
const { spawn } = require('child_process');
const { mkdtempSync, readdirSync, rmSync } = require('fs');
const os = require('os');
const { join } = require('path');

const root = join(__dirname, '..');
const only = process.argv.slice(2);
const suites = readdirSync(join(root, 'test-ui'))
  .filter(name => name.endsWith('-it.mjs') && (!only.length || only.some(part => name.includes(part))))
  .sort();
if (!suites.length) {
  console.error(`No UI suite matches ${only.length ? only.join(', ') : 'test-ui/*-it.mjs'}`);
  process.exit(1);
}

const home = mkdtempSync(join(os.tmpdir(), 'clideck-ui-home-'));
const env = { ...process.env, HOME: home, SHELL: '/bin/sh', HISTFILE: '/dev/null' };
for (const key of Object.keys(env)) if (key.startsWith('CLIDECK_') && key !== 'CLIDECK_PACKAGE_ROOT') delete env[key];

function run(name) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [join('test-ui', name)], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ name, ok: code === 0, signal, output }); });
  });
}

async function main() {
  const jobs = Math.max(1, Number(process.env.CLIDECK_UI_JOBS) || Math.min(8, os.availableParallelism()));
  const results = new Array(suites.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, suites.length) }, async () => {
    while (next < suites.length) { const i = next++; results[i] = await run(suites[i]); }
  }));
  const failed = [];
  for (const result of results) {
    console.log(`${result.ok ? 'ok    ' : 'FAIL  '} ${result.name}${result.signal ? ` (killed by ${result.signal})` : ''}`);
    if (!result.ok) {
      failed.push(result.name);
      const tail = result.output.trim().split('\n').slice(-15).join('\n');
      if (tail) console.log(tail.replace(/^/gm, '      '));
    }
  }
  console.log(`\n${suites.length - failed.length}/${suites.length} UI suites passed`);
  rmSync(home, { recursive: true, force: true });
  if (failed.length) process.exitCode = 1;
}
main();
