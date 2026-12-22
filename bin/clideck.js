#!/usr/bin/env node

// Fork: CLIDECK_OFFLINE must be in force before any other module can open a socket.
try { require('../src/network-guard').install(); }
catch (error) { console.error(error.message); process.exit(1); }

const { run } = require('../src/cli');

run(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
