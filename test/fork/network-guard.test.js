'use strict';
// CLIDECK_OFFLINE kill switch. Every enforcement check runs in a separate Node process so the
// test runner itself is never patched. No test needs real internet: blocked attempts must fail
// with EACCES/ECLIDECKOFFLINE before any packet leaves, and agent isolation is shown by the
// PTY sharing the host's network namespace.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readlinkSync } = require('node:fs');
const { join } = require('node:path');
const { parseOffline, isLoopbackIp, lookupAllowed, stripAgentEnv } = require('../../src/network-guard');

const root = join(__dirname, '../..');
const linux = process.platform === 'linux';

function run(code, env = {}) {
  const result = spawnSync(process.execPath, ['-e', code], {
    cwd: root, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, CLIDECK_OFFLINE: '1', ...env },
  });
  assert.equal(result.status, 0, `child failed: ${result.stderr}`);
  const line = result.stdout.trim().split('\n').pop();
  return JSON.parse(line);
}

const PRELUDE = `
  require('./src/network-guard').install();
  const out = {};
  const settle = (promise) => promise.then(v => ({ ok: true, v }), e => ({ ok: false, code: e.code || e.cause?.code, message: String(e.message) }));
  const connect = (host, port) => new Promise(resolve => {
    const socket = require('net').connect({ host, port });
    const timer = setTimeout(() => { socket.destroy(); resolve('timeout'); }, 3000);
    socket.on('connect', () => { clearTimeout(timer); socket.destroy(); resolve('connected'); });
    socket.on('error', e => { clearTimeout(timer); resolve(e.code); });
  });
`;

test('the switch value is parsed fail-closed', () => {
  for (const value of [undefined, '', '0', 'false', 'off', 'no', ' OFF ']) assert.equal(parseOffline(value).offline, false, String(value));
  for (const value of ['1', 'true', 'on', 'yes', 'TRUE']) assert.equal(parseOffline(value).offline, true, value);
  const odd = parseOffline('please');
  assert.equal(odd.offline, true);
  assert.match(odd.warning, /not a recognised value/);
});

test('only loopback addresses and localhost names count as local', () => {
  for (const address of ['127.0.0.1', '127.255.0.9', '::1', '0:0:0:0:0:0:0:1', '::1%lo', '[::1%lo]', '0:0:0:0:0:0:0:1%lo', '::ffff:127.0.0.1', '[::1]']) {
    assert.equal(isLoopbackIp(address), true, address);
  }
  for (const address of [
    '192.0.2.1', '10.0.0.1', '::ffff:192.0.2.1', '0.0.0.0', '::', 'fe80::1',
    '127.0.0.1%exfil.example', '::ffff:127.0.0.1%exfil.example',
    '[127.0.0.1]', '[::1', '::1]', '127.999.0.1', '::1%', '::1%%lo',
  ]) {
    assert.equal(isLoopbackIp(address), false, address);
  }
  // lookupAllowed performs zero stripping so crafted DNS exfiltration strings never reach getaddrinfo.
  for (const host of ['localhost', 'LOCALHOST', '127.0.0.1', '::1', '0.0.0.0']) {
    assert.equal(lookupAllowed(host), true, host);
  }
  for (const host of [
    '127.0.0.1%secret.example.com', '::1%secret.example.com', '::1%lo',
    '[::1]', '[127.0.0.1]', '[::1', '::1]', 'localhost.', 'secret.localhost', 'example.com',
  ]) {
    assert.equal(lookupAllowed(host), false, host);
  }
});

test('agent environments never carry the switch', () => {
  const env = stripAgentEnv({ CLIDECK_OFFLINE: '1', clideck_offline: '1', CLIDECK_OFFLINE_ALLOW_MONITORS: '1', PATH: '/bin', CLIDECK_URL: 'x' });
  assert.deepEqual(env, { PATH: '/bin', CLIDECK_URL: 'x' });
});

test('engine sockets, DNS and UDP are blocked while loopback keeps working', { skip: !linux }, () => {
  const result = run(`${PRELUDE}
    (async () => {
      out.tcp = await connect('192.0.2.1', 9);
      out.tcp6 = await connect('2001:db8::1', 9);
      out.customLookup = await new Promise(resolve => {
        const s = require('net').connect({ host: 'localhost', port: 9, lookup: (h, o, cb) => o?.all ? cb(null, [{ address: '192.0.2.7', family: 4 }]) : cb(null, '192.0.2.7', 4) });
        s.on('error', e => resolve(e.code)); s.on('connect', () => { s.destroy(); resolve('connected'); });
      });
      out.fetch = await settle(fetch('http://example.com/'));
      out.lookup = await settle(require('dns').promises.lookup('example.com'));
      out.resolve = await settle(require('dns').promises.resolve4('example.com'));
      out.resolver = await settle(new (require('dns').promises.Resolver)().resolveTxt('example.com'));
      out.udp = await new Promise(resolve => {
        const sock = require('dgram').createSocket('udp4');
        sock.send('x', 9, '192.0.2.1', e => { sock.close(); resolve(e ? e.code : 'sent'); });
      });
      const http = require('http');
      const server = http.createServer((q, r) => r.end('local-ok')).listen(0, '127.0.0.1');
      await new Promise(r => server.once('listening', r));
      const port = server.address().port;
      out.loopbackFetch = await settle(fetch('http://127.0.0.1:' + port + '/').then(r => r.text()));
      out.localhostFetch = await settle(fetch('http://localhost:' + port + '/').then(r => r.text()));
      server.close();
      console.log(JSON.stringify(out));
    })();`);
  assert.equal(result.tcp, 'EACCES');
  assert.equal(result.tcp6, 'EACCES');
  assert.equal(result.customLookup, 'EACCES', 'a custom lookup cannot smuggle a remote address past the handle check');
  assert.equal(result.fetch.ok, false);
  assert.equal(result.fetch.code, 'ECLIDECKOFFLINE');
  assert.equal(result.lookup.code, 'ECLIDECKOFFLINE');
  assert.equal(result.resolve.ok, false, 'c-ares queries are refused');
  assert.equal(result.resolver.ok, false, 'Resolver instances are refused');
  assert.equal(result.udp, 'EACCES');
  assert.deepEqual(result.loopbackFetch, { ok: true, v: 'local-ok' });
  assert.deepEqual(result.localhostFetch, { ok: true, v: 'local-ok' });
});

test('worker threads start guarded, even with an empty environment', { skip: !linux }, () => {
  const result = run(`${PRELUDE}
    const { Worker } = require('worker_threads');
    const body = "const s=require('net').connect(9,'192.0.2.1');s.on('error',e=>require('worker_threads').parentPort.postMessage(e.code));s.on('connect',()=>require('worker_threads').parentPort.postMessage('connected'))";
    const once = (options) => new Promise(resolve => new Worker(body, { eval: true, ...options }).once('message', resolve));
    (async () => {
      out.inherited = await once({});
      out.emptyEnv = await once({ env: {} });
      out.esm = await new Promise(resolve => new Worker("import('node:child_process').then(m => require('worker_threads').parentPort.postMessage(m.spawn.name))", { eval: true }).once('message', resolve));
      console.log(JSON.stringify(out));
    })();`);
  assert.equal(result.inherited, 'EACCES');
  assert.equal(result.emptyEnv, 'EACCES');
  assert.equal(result.esm, 'guardedFileSpawn', 'ESM named imports see the guarded child_process');
});

test('helper processes run in an empty network namespace unless explicitly exempt', { skip: !linux }, () => {
  const host = readlinkSync('/proc/self/ns/net');
  const result = run(`${PRELUDE}
    const cp = require('child_process');
    const { NETWORK_EXEMPT } = require('./src/network-guard');
    const ns = "readlink /proc/self/ns/net";
    out.execFileSync = cp.execFileSync('sh', ['-c', ns], { encoding: 'utf8' }).trim();
    out.execSync = cp.execSync(ns, { encoding: 'utf8' }).trim();
    out.spawnSync = cp.spawnSync('readlink', ['/proc/self/ns/net'], { encoding: 'utf8' }).stdout.trim();
    out.shellOption = cp.spawnSync(ns, { shell: true, encoding: 'utf8' }).stdout.trim();
    out.uid = cp.execFileSync('id', ['-u'], { encoding: 'utf8' }).trim();
    out.exempt = cp.spawnSync('readlink', ['/proc/self/ns/net'], { encoding: 'utf8', [NETWORK_EXEMPT]: 'test' }).stdout.trim();
    out.badExempt = cp.spawnSync('readlink', ['/proc/self/ns/net'], { encoding: 'utf8', [NETWORK_EXEMPT]: '' }).stdout.trim();
    out.forgedExempt = cp.spawnSync('readlink', ['/proc/self/ns/net'], { encoding: 'utf8', [Symbol.for('clideck.networkExempt')]: 'forged' }).stdout.trim();
    cp.execFile('readlink', ['/proc/self/ns/net'], (e, stdout) => {
      out.execFile = String(stdout).trim();
      const forked = cp.spawnSync(process.execPath, ['-e', "console.log('x')"], { encoding: 'utf8' });
      out.nodeChild = forked.status;
      console.log(JSON.stringify(out));
    });`);
  for (const key of ['execFileSync', 'execSync', 'spawnSync', 'shellOption', 'execFile', 'badExempt', 'forgedExempt']) {
    assert.match(result[key], /^net:\[\d+\]$/, key);
    assert.notEqual(result[key], host, `${key} must not share the engine's network namespace`);
  }
  assert.equal(result.exempt, host, 'an exempt helper keeps the host namespace');
  assert.equal(result.uid, String(process.getuid()), 'the namespace keeps the real uid');
  assert.equal(result.nodeChild, 0);
});

test('fork() children are guarded in-process', { skip: !linux }, () => {
  const result = run(`${PRELUDE}
    const { writeFileSync, mkdtempSync } = require('fs');
    const dir = mkdtempSync(require('path').join(require('os').tmpdir(), 'guard-fork-'));
    const file = require('path').join(dir, 'child.js');
    writeFileSync(file, "const s=require('net').connect(9,'192.0.2.1');s.on('error',e=>process.send(e.code,()=>process.exit(0)));s.on('connect',()=>process.send('connected',()=>process.exit(0)))");
    const child = require('child_process').fork(file, [], { env: {} });
    const done = () => { require('fs').rmSync(dir, { recursive: true, force: true }); console.log(JSON.stringify(out)); };
    child.once('message', code => { out.fork = code; });
    child.once('exit', status => { out.exit = status; done(); });
    let refused = '';
    try { require('child_process').fork(file, [], { execPath: '/bin/sh' }); } catch (error) { refused = error.code; }
    out.foreignExecPath = refused;`);
  assert.equal(result.fork, 'EACCES');
  assert.equal(result.foreignExecPath, 'ECLIDECKOFFLINE', 'fork() with a foreign execPath is refused');
});

test('agent PTYs keep the host network and never see the switch', { skip: !linux }, () => {
  const host = readlinkSync('/proc/self/ns/net');
  const result = run(`${PRELUDE}
    const pty = require('./src/pty');
    const term = pty.spawn('/bin/sh', ['-c', 'readlink /proc/self/ns/net; echo "flag=\${CLIDECK_OFFLINE:-unset} monitors=\${CLIDECK_OFFLINE_ALLOW_MONITORS:-unset}"; "' + process.execPath + '" -e "console.log(\\'lookup=\\' + require(\\'dns\\').lookup.name)"'],
      { cols: 120, rows: 10, env: { ...process.env } });
    let text = '';
    term.onData(d => { text += d; });
    term.onExit(() => { out.text = text; console.log(JSON.stringify(out)); });`, { CLIDECK_OFFLINE_ALLOW_MONITORS: '1' });
  assert.match(result.text, new RegExp(host.replace(/[[\]]/g, '\\$&')), 'the agent shares the host network namespace');
  assert.match(result.text, /flag=unset monitors=unset/);
  assert.match(result.text, /lookup=lookup\b/, 'a Node agent inside the PTY is not patched');
});

test('the engine starts offline, serves a same-origin CSP and loads plugin workers', { skip: !linux, timeout: 30_000 }, () => {
  const result = run(`${PRELUDE}
    const { mkdtempSync, rmSync } = require('fs');
    const dataDir = mkdtempSync(require('path').join(require('os').tmpdir(), 'guard-engine-'));
    const { HeadlessServer } = require('./src/server');
    const server = new HeadlessServer({ port: 0, dataDir });
    (async () => {
      const { httpUrl } = await server.listen();
      const page = await fetch(httpUrl + '/');
      out.status = page.status;
      out.csp = page.headers.get('content-security-policy');
      for (let i = 0; i < 50 && !server.pluginManager.snapshot().some(p => p.enabled && p.status === 'ready'); i++) await new Promise(r => setTimeout(r, 100));
      out.plugins = server.pluginManager.snapshot().filter(p => p.enabled).map(p => [p.id, p.status]);
      const content = server.contentStore.addPayload('guard-test', '<p>hi</p>', 'html', 'guard.html');
      const preview = await fetch(httpUrl + content.url);
      out.previewCsp = preview.headers.get('content-security-policy');
      const { Updates } = require('./src/updates');
      let registry = 0;
      const updates = new Updates({ check: async () => { registry += 1; return { state: 'current' }; } });
      const state = await updates.check();
      updates.close?.();
      out.update = state.state; out.registryCalls = registry;
      await server.close();
      rmSync(dataDir, { recursive: true, force: true });
      console.log(JSON.stringify(out));
    })().catch(e => { console.error(e); process.exit(1); });`);
  assert.equal(result.status, 200);
  assert.match(result.csp, /connect-src 'self'/);
  assert.ok(result.plugins.length > 0, 'default plugins are enabled');
  for (const [id, status] of result.plugins) assert.equal(status, 'ready', `plugin ${id} runs in a guarded worker`);
  assert.match(result.previewCsp, /^sandbox allow-scripts; .*connect-src 'self'/, 'agent HTML previews are confined too');
  assert.equal(result.update, 'offline');
  assert.equal(result.registryCalls, 0, 'no registry request is attempted');
});

test('without the switch nothing is patched', { skip: !linux }, () => {
  const result = run(`
    require('./src/network-guard').install();
    console.log(JSON.stringify({ lookup: require('dns').lookup.name, spawn: require('child_process').spawn.name,
      worker: require('worker_threads').Worker.name, offline: require('./src/network-guard').offline() }));`, { CLIDECK_OFFLINE: '' });
  assert.deepEqual(result, { lookup: 'lookup', spawn: 'spawn', worker: 'Worker', offline: false });
});

test('wrappers keep Node semantics: async spawn, missing binaries, promisify shapes, .localhost', { skip: !linux }, () => {
  const host = readlinkSync('/proc/self/ns/net');
  const result = run(`${PRELUDE}
    const cp = require('child_process');
    const { promisify } = require('util');
    (async () => {
      out.asyncSpawn = await new Promise(resolve => { let t = ''; const c = cp.spawn('readlink', ['/proc/self/ns/net']); c.stdout.on('data', d => t += d); c.on('close', () => resolve(t.trim())); });
      out.missingSpawn = await new Promise(resolve => { const c = cp.spawn('clideck-no-such-binary'); c.on('error', e => resolve(e.code)); c.on('close', s => resolve('close:' + s)); });
      out.missingExecFile = await new Promise(resolve => cp.execFile('clideck-no-such-binary', [], e => resolve(e && e.code)));
      try { cp.execFileSync('clideck-no-such-binary'); } catch (e) { out.missingSync = e.code; }
      const pe = await promisify(cp.execFile)('readlink', ['/proc/self/ns/net']);
      out.promisifyExecFile = { keys: Object.keys(pe).sort(), stdout: pe.stdout.trim() };
      const px = await promisify(cp.exec)('echo hi');
      out.promisifyExec = px.stdout.trim();
      out.promisifyLookup = await promisify(require('dns').lookup)('localhost');
      out.promisifyBlocked = await promisify(require('dns').lookup)('example.com').then(() => 'resolved', e => e.code);
      out.localhostSub = await settle(require('dns').promises.lookup('secret.localhost'));
      out.register = (() => { try { require('module').register('data:text/javascript,'); return 'allowed'; } catch (e) { return e.code; } })();
      console.log(JSON.stringify(out));
    })();`);
  assert.match(result.asyncSpawn, /^net:\[\d+\]$/);
  assert.notEqual(result.asyncSpawn, host);
  assert.equal(result.missingSpawn, 'ENOENT', 'a missing binary still raises ENOENT, not exit 127');
  assert.equal(result.missingExecFile, 'ENOENT');
  assert.equal(result.missingSync, 'ENOENT');
  assert.deepEqual(result.promisifyExecFile.keys, ['stderr', 'stdout']);
  assert.notEqual(result.promisifyExecFile.stdout, host, 'promisified execFile is still namespaced');
  assert.equal(result.promisifyExec, 'hi');
  assert.equal(typeof result.promisifyLookup.address, 'string');
  assert.equal(result.promisifyBlocked, 'ECLIDECKOFFLINE');
  assert.equal(result.localhostSub.code, 'ECLIDECKOFFLINE');
  assert.equal(result.register, 'ECLIDECKOFFLINE', 'loader hooks would run on an unguarded thread');
});

test('workers stay guarded when node runs with process-wide flags', { skip: !linux }, () => {
  const out = spawnSync(process.execPath, ['--max-old-space-size=512', '--expose-gc', '-e', `
    require('./src/network-guard').install();
    const { Worker } = require('worker_threads');
    new Worker("const s=require('net').connect(9,'192.0.2.1');s.on('error',e=>require('worker_threads').parentPort.postMessage(e.code))", { eval: true })
      .once('message', m => console.log(JSON.stringify({ worker: m }))).once('error', e => console.log(JSON.stringify({ error: e.code })));`],
  { cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, CLIDECK_OFFLINE: '1' } });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout.trim().split('\n').pop()), { worker: 'EACCES' });
});

test('startup self-tests are silent', { skip: !linux }, () => {
  const out = spawnSync(process.execPath, ['-e', "require('./src/network-guard').install(); new (require('worker_threads').Worker)('1', { eval: true }).on('exit', () => {})"],
    { cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, CLIDECK_OFFLINE: '1' } });
  assert.equal(out.status, 0, out.stderr);
  assert.doesNotMatch(out.stderr, /blocked/, 'the self-test probe is expected to be blocked and must not be reported');
});

test('hardening: DNS exfil strings, Worker execArgv bypass, fork NODE_OPTIONS, UDP multicast, lookupService guard, relative cwd', { skip: !linux }, () => {
  const host = readlinkSync('/proc/self/ns/net');
  const result = run(`${PRELUDE}
    const { writeFileSync, chmodSync, mkdtempSync, rmSync } = require('fs');
    const { join } = require('path');
    const { pathToFileURL } = require('url');
    const os = require('os');
    const cp = require('child_process');
    const dns = require('dns');
    const dgram = require('dgram');
    const { Worker } = require('worker_threads');
    const preload = join(process.cwd(), 'src', 'network-guard-preload.js');
    const dir = mkdtempSync(join(os.tmpdir(), 'guard-harden-'));
    const earlyScript = join(dir, 'early.js');
    writeFileSync(earlyScript, "globalThis.__earlyBlocked = false; try { require('dns').lookup('example.com', (e) => {}); } catch {} const s = require('net').connect(9, '192.0.2.1'); s.on('error', e => { globalThis.__earlyCode = e.code; });");
    const forkEarly = join(dir, 'fork-early.js');
    writeFileSync(forkEarly, "globalThis.__ranNodeOptions = true;");
    const forkChild = join(dir, 'fork-child.js');
    writeFileSync(forkChild, "process.send({ nodeOptions: process.env.NODE_OPTIONS || null, ran: Boolean(globalThis.__ranNodeOptions) }, () => process.exit(0));");
    const relScript = join(dir, 'rel.sh');
    writeFileSync(relScript, "#!/bin/sh\\nreadlink /proc/self/ns/net\\n");
    chmodSync(relScript, 0o755);

    (async () => {
      // 1. Crafted DNS exfiltration strings must be blocked before getaddrinfo.
      out.dnsPercent4 = await settle(dns.promises.lookup('127.0.0.1%secret.example.com'));
      out.dnsPercent6 = await settle(dns.promises.lookup('::1%secret.example.com'));
      out.dnsBracket = await settle(dns.promises.lookup('[::1]'));
      out.dnsDot = await settle(dns.promises.lookup('localhost.'));

      // 2. Worker execArgv bypasses: -- before --require, or another -r before preload.
      const runWorker = (execArgv, code) => new Promise((resolve, reject) => {
        const w = new Worker(code, { eval: true, execArgv });
        w.once('message', resolve);
        w.once('error', reject);
      });
      out.workerDashDash = await runWorker(
        ['--', '--require', preload],
        "const s=require('net').connect(9,'192.0.2.1');s.on('error',e=>require('worker_threads').parentPort.postMessage(e.code));"
      );
      out.workerEarlyRequire = await runWorker(
        ['-r', earlyScript, '-r', preload],
        "setTimeout(() => require('worker_threads').parentPort.postMessage(globalThis.__earlyCode || 'none'), 30);"
      );

      // 3. fork() strips NODE_OPTIONS both from explicit env and inherited process.env.
      process.env.NODE_OPTIONS = '--require ' + forkEarly;
      out.forkExplicitEnv = await new Promise((resolve) => {
        const c = cp.fork(forkChild, [], { env: { NODE_OPTIONS: '--require ' + forkEarly } });
        c.once('message', resolve);
      });
      out.forkInheritedEnv = await new Promise((resolve) => {
        const c = cp.fork(forkChild, []);
        c.once('message', resolve);
      });
      delete process.env.NODE_OPTIONS;

      // 4. Relative executable path resolved against options.cwd (string and URL) and missing PATH fallback.
      out.relStrCwd = cp.spawnSync('./rel.sh', [], { cwd: dir, encoding: 'utf8' }).stdout.trim();
      out.relUrlCwd = cp.spawnSync('./rel.sh', [], { cwd: pathToFileURL(dir), encoding: 'utf8' }).stdout.trim();
      out.noPathFallback = cp.spawnSync('true', [], { env: {} }).status;

      // 5. UDP multicast membership is blocked.
      out.udpMulticast = await new Promise((resolve) => {
        const sock = dgram.createSocket('udp4');
        sock.bind(0, '127.0.0.1', () => {
          let addCode = 'allowed', ssmCode = 'allowed';
          try { sock.addMembership('224.0.0.251'); } catch (e) { addCode = e.code; }
          try { sock.addSourceSpecificMembership('192.0.2.1', '232.0.0.1'); } catch (e) { ssmCode = e.code; }
          sock.close();
          resolve({ addCode, ssmCode });
        });
      });

      // 6. lookupService with non-function callback raises Node's own TypeError synchronously.
      try { dns.lookupService('192.0.2.1', 80, null); out.badLookupService = 'no-throw'; }
      catch (e) { out.badLookupService = e.code || e.name; }

      rmSync(dir, { recursive: true, force: true });
      console.log(JSON.stringify(out));
    })().catch(e => { rmSync(dir, { recursive: true, force: true }); console.error(e); process.exit(1); });`);

  for (const key of ['dnsPercent4', 'dnsPercent6', 'dnsBracket', 'dnsDot']) {
    assert.equal(result[key].code, 'ECLIDECKOFFLINE', key);
  }
  assert.equal(result.workerDashDash, 'EACCES');
  assert.equal(result.workerEarlyRequire, 'EACCES', 'preload must run before any caller -r module');
  assert.deepEqual(result.forkExplicitEnv, { nodeOptions: null, ran: false });
  assert.deepEqual(result.forkInheritedEnv, { nodeOptions: null, ran: false });
  assert.match(result.relStrCwd, /^net:\[\d+\]$/);
  assert.notEqual(result.relStrCwd, host);
  assert.match(result.relUrlCwd, /^net:\[\d+\]$/);
  assert.notEqual(result.relUrlCwd, host);
  assert.equal(result.noPathFallback, 0, 'env without PATH falls back to /usr/bin:/bin');
  assert.equal(result.udpMulticast.addCode, 'EACCES');
  assert.equal(result.udpMulticast.ssmCode, 'EACCES');
  assert.equal(result.badLookupService, 'ERR_INVALID_ARG_TYPE');
});

test('monitors keep network access only on an explicit true value', { skip: !linux }, () => {
  const allowed = flag => run(`require('./src/network-guard').install(); console.log(JSON.stringify(require('./src/network-guard').monitorsAllowed()))`,
    { CLIDECK_OFFLINE_ALLOW_MONITORS: flag });
  for (const value of ['1', 'true', 'on', 'yes', ' TRUE ']) assert.equal(allowed(value), true, value);
  // An unknown value reads as "offline on" for the main switch; for this grant it must read as off.
  for (const value of ['', '0', 'false', 'off', 'no', 'disabled', 'please']) assert.equal(allowed(value), false, value);
});

test('the offline policy for the browser pins base-uri, plugins and WebRTC', () => {
  const { OFFLINE_CSP } = require('../../src/network-guard');
  for (const directive of ["connect-src 'self'", "base-uri 'self'", "object-src 'none'", "webrtc 'block'"]) {
    assert.ok(OFFLINE_CSP.split('; ').includes(directive), directive);
  }
});
