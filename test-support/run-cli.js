'use strict';
// Runs bin/clideck.js with the (hermetic) test environment plus `env`, and resolves { code, stdout, stderr }.
// A test that wants an engine passes CLIDECK_URL; without one the preload's closed-port URL applies, so the CLI
// can never reach a live engine on the default port.
const { spawn } = require('node:child_process');
const { resolve } = require('node:path');

const CLI = resolve(__dirname, '../bin/clideck.js');

function runCli(args, env = {}, input = '', cwd) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      ...(cwd && { cwd }),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => done({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

module.exports = { runCli, CLI };
