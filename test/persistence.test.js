const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const WebSocket = require('ws');
const { DEFAULT_DATA_DIR, SessionPersistence } = require('../src/persistence');
const { HeadlessServer } = require('../src/server');

function temporaryDirectory(name) {
  return mkdtempSync(join(tmpdir(), name));
}

function fakeSession(id = 'session-one') {
  return {
    id,
    provider: { id: 'claude-code' },
    name: 'Reviewer',
    cwd: '/tmp/project',
    cols: 100,
    rows: 30,
    latestUpdate: '',
  };
}

test('v2 persistence uses its own data directory', () => {
  assert.equal(DEFAULT_DATA_DIR.endsWith('/.clideck-next'), true);
  assert.equal(DEFAULT_DATA_DIR.endsWith('/.clideck'), false);
});

function waitFor(messages, predicate, timeoutMs = 2000) {
  const existing = messages.find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const value = messages.find(predicate);
      if (!value) return;
      clearInterval(timer);
      clearTimeout(timeout);
      resolve(value);
    }, 5);
    const timeout = setTimeout(() => {
      clearInterval(timer);
      reject(new Error('timed out waiting for replay event'));
    }, timeoutMs);
  });
}

async function connect(url) {
  const socket = new WebSocket(url);
  const messages = [];
  socket.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return { socket, messages };
}

test('registry and capped terminal history survive reload', () => {
  const dataDir = temporaryDirectory('clideck-next-persistence-');
  let tick = 0;
  try {
    const persistence = new SessionPersistence({
      dataDir,
      historyLimit: 10,
      debounceMs: 10_000,
      now: () => `time-${++tick}`,
    });
    const session = fakeSession();
    session.muted = true;
    persistence.register(session);
    persistence.appendHistory(session.id, '12345678');
    persistence.appendHistory(session.id, 'abcdefgh');
    persistence.recordFinal(session.id, 'final answer', 123456);
    persistence.recordResumeMetadata(session.id, {
      handle: 'native-session-id',
      transcriptPath: '/tmp/native-session-id.jsonl',
    });
    persistence.close();

    const restored = new SessionPersistence({ dataDir, historyLimit: 10 });
    assert.deepEqual(restored.get(session.id), {
      id: session.id,
      provider: 'claude-code',
      name: 'Reviewer',
      cwd: '/tmp/project',
      cols: 100,
      rows: 30,
      muted: true,
      readAloud: false,
      createdAt: 'time-1',
      lastActive: 'time-5',
      lastFinal: 'final answer',
      lastAgentAt: 123456,
      resumeHandle: 'native-session-id',
      transcriptPath: '/tmp/native-session-id.jsonl',
      promptIds: [],
      autoClear: false,
      autoClearMinTokens: 256000,
      historyTruncated: true,   // fork: the capped history is flagged so the UI can show the trimmed pill
    });
    assert.equal(restored.historyTail(session.id), '78abcdefgh');
    restored.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('dormant sessions replay metadata, final preview, and history and can be removed', async () => {
  const dataDir = temporaryDirectory('clideck-next-dormant-');
  const lastActive = '2026-08-01T09:30:00.000Z';
  const seed = new SessionPersistence({ dataDir, debounceMs: 10_000, now: () => lastActive });
  const session = fakeSession('dormant-session');
  seed.register(session);
  seed.recordFinal(session.id, 'saved final', 4242);
  seed.appendHistory(session.id, '\x1b[32msaved terminal\x1b[0m');
  seed.close();

  let server = new HeadlessServer({ port: 0, dataDir });
  let client;
  try {
    const address = await server.listen();
    client = await connect(address.url);
    await waitFor(client.messages, (event) => event.type === 'output');

    assert.deepEqual(client.messages.slice(0, 3).map((event) => event.type), [
      'session.created',
      'agent.update',
      'output',
    ]);
    assert.equal(client.messages[0].sessionId, session.id);
    assert.equal(client.messages[0].name, 'Reviewer');
    assert.equal(client.messages[0].live, false);
    assert.equal(client.messages[0].pid, null);
    assert.equal(client.messages[0].muted, false);
    assert.equal(client.messages[0].lastAgentAt, 4242);
    assert.equal(client.messages[0].lastActive, lastActive);
    assert.equal(client.messages[1].text, 'saved final');
    assert.equal(client.messages[2].data, '\x1b[32msaved terminal\x1b[0m');
    assert.equal(client.messages[2].replay, true);

    // Opening CliDeck again must preserve when this session was used.
    client.socket.close();
    await server.close();
    server = new HeadlessServer({ port: 0, dataDir });
    client = await connect((await server.listen()).url);
    const replayed = await waitFor(client.messages, (event) => event.type === 'session.created');
    assert.equal(replayed.lastActive, lastActive);

    client.socket.send(JSON.stringify({ type: 'prompt', sessionId: session.id, text: 'ignored' }));
    client.socket.send(JSON.stringify({ type: 'input', sessionId: session.id, data: 'ignored' }));
    client.socket.send(JSON.stringify({ type: 'resize', sessionId: session.id, cols: 80, rows: 20 }));
    client.socket.send(JSON.stringify({ type: 'session.close', sessionId: session.id }));
    const closed = await waitFor(client.messages, (event) => event.type === 'session.closed');

    assert.equal(server.persistence.has(session.id), false);
    assert.equal(client.socket.readyState, WebSocket.OPEN);
    assert.equal(closed.exitCode, null);
    assert.equal(closed.signal, null);
  } finally {
    client?.socket.close();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('closing a live session removes its persisted row across engine restart', async () => {
  const dataDir = temporaryDirectory('clideck-next-live-delete-');
  let server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0 });
  let client;
  try {
    let address = await server.listen();
    client = await connect(address.url);
    client.socket.send(JSON.stringify({
      type: 'session.create',
      provider: 'shell',
      name: 'Delete me',
      cwd: dataDir,
    }));
    const created = await waitFor(
      client.messages,
      (event) => event.type === 'session.created' && event.name === 'Delete me',
    );
    client.socket.send(JSON.stringify({
      type: 'session.close', sessionId: created.sessionId,
    }));
    await waitFor(
      client.messages,
      (event) => event.type === 'session.closed' && event.sessionId === created.sessionId,
    );
    assert.equal(server.persistence.has(created.sessionId), false);

    client.socket.close();
    client = null;
    await server.close();
    server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0 });
    address = await server.listen();
    assert.deepEqual(server.persistence.list(), []);
  } finally {
    client?.socket.close();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a session whose process exits becomes dormant without leaving the session panel', async () => {
  const dataDir = temporaryDirectory('clideck-next-natural-exit-');
  const server = new HeadlessServer({ port: 0, dataDir, autoSaveMs: 0 });
  let client;
  try {
    const address = await server.listen();
    client = await connect(address.url);
    client.socket.send(JSON.stringify({
      type: 'session.create',
      provider: 'shell',
      name: 'Natural exit',
      cwd: dataDir,
    }));
    const created = await waitFor(
      client.messages,
      (event) => event.type === 'session.created' && event.name === 'Natural exit',
    );

    client.socket.send(JSON.stringify({
      type: 'input', sessionId: created.sessionId, data: 'exit\r',
    }));
    const dormant = await waitFor(
      client.messages,
      (event) => event.type === 'session.created'
        && event.sessionId === created.sessionId
        && event.live === false,
    );

    assert.equal(dormant.name, 'Natural exit');
    assert.equal(dormant.cwd, dataDir);
    assert.equal(dormant.pid, null);
    assert.equal(server.persistence.has(created.sessionId), true);
    assert.equal(client.messages.some((event) => (
      event.type === 'session.closed' && event.sessionId === created.sessionId
    )), false);
  } finally {
    client?.socket.close();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('late clients receive live terminal history before current live state', async () => {
  const dataDir = temporaryDirectory('clideck-next-live-replay-');
  const server = new HeadlessServer({ port: 0, dataDir });
  const stored = fakeSession('live-session');
  server.persistence.register(stored);
  server.persistence.appendHistory(stored.id, 'terminal tail');
  server.persistence.flushHistory(stored.id);
  const live = {
    ...stored,
    closed: false,
    status: 'idle',
    latestUpdate: 'latest answer',
    menu: [],
    snapshot: () => ({
      type: 'session.created',
      sessionId: stored.id,
      protocol: 1,
      provider: 'claude-code',
      name: stored.name,
      cwd: stored.cwd,
      cols: stored.cols,
      rows: stored.rows,
      muted: false,
      live: true,
    }),
    close() {
      this.closed = true;
    },
  };
  server.sessions.set(live.id, live);
  let client;
  try {
    const address = await server.listen();
    client = await connect(address.url);
    await waitFor(client.messages, (event) => event.type === 'agent.update');

    assert.deepEqual(client.messages.slice(0, 4).map((event) => event.type), [
      'session.created',
      'output',
      'status',
      'agent.update',
    ]);
    assert.equal(client.messages[0].live, true);
    assert.equal(client.messages[1].data, 'terminal tail');
    assert.equal(client.messages[1].replay, true);
  } finally {
    client?.socket.close();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('debounced persistence timers catch transient disk errors and keep dirty state for retry', async () => {
  const dataDir = temporaryDirectory('clideck-next-debounce-err-');
  const persistence = new SessionPersistence({ dataDir, debounceMs: 15 });
  try {
    persistence.register(fakeSession('s1'));
    const origSave = persistence.saveRegistry.bind(persistence);
    const origFlush = persistence.flushHistory.bind(persistence);
    let saveAttempts = 0;
    let flushAttempts = 0;
    persistence.saveRegistry = () => { saveAttempts += 1; throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
    persistence.flushHistory = () => { flushAttempts += 1; throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
    persistence.update('s1', { name: 'Updated' });
    persistence.appendHistory('s1', 'buffered line\r\n');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(saveAttempts >= 1);
    assert.ok(flushAttempts >= 1);
    // Restore real methods and flush: dirty state was preserved and writes cleanly.
    persistence.saveRegistry = origSave;
    persistence.flushHistory = origFlush;
    persistence.flush();
    const reloaded = new SessionPersistence({ dataDir });
    assert.equal(reloaded.get('s1').name, 'Updated');
    assert.equal(reloaded.historyTail('s1'), 'buffered line\r\n');
    reloaded.close();
  } finally {
    persistence.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('ConfigStore detects broken symlinks, recovers deleted config.json with preserved:null, and writes 0600', () => {
  const { symlinkSync, statSync, unlinkSync, writeFileSync } = require('fs');
  const { ConfigStore, DEFAULT_CONFIG } = require('../src/config-store');

  const brokenDir = temporaryDirectory('clideck-next-config-link-');
  try {
    symlinkSync(join(brokenDir, 'does-not-exist.json'), join(brokenDir, 'config.json'));
    const store = new ConfigStore({ dataDir: brokenDir, freshInstall: true });
    assert.equal(store.recoveryStatus().reason, 'not_a_file');
    assert.throws(() => store.recover(), { code: 'config_recovery_required' });
    unlinkSync(join(brokenDir, 'config.json'));
    const recovered = store.recover();
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.preserved, null);
    assert.deepEqual(recovered.config, DEFAULT_CONFIG);
    assert.equal(store.recoveryStatus(), null);
    assert.equal(statSync(join(brokenDir, 'config.json')).mode & 0o777, 0o600);
  } finally {
    rmSync(brokenDir, { recursive: true, force: true });
  }

  const deletedDir = temporaryDirectory('clideck-next-config-del-');
  try {
    writeFileSync(join(deletedDir, 'config.json'), '{broken');
    const store = new ConfigStore({ dataDir: deletedDir });
    assert.equal(store.recoveryStatus().reason, 'malformed_json');
    unlinkSync(join(deletedDir, 'config.json'));
    const result = store.recover();
    assert.equal(result.recovered, true);
    assert.equal(result.preserved, null);
    assert.equal(statSync(join(deletedDir, 'config.json')).mode & 0o777, 0o600);
  } finally {
    rmSync(deletedDir, { recursive: true, force: true });
  }
});

test('ContentStore.addOpenFile wraps readText failures as ContentError and Files handles symlinks, chown EPERM, and EXDEV', async () => {
  const { mkdirSync, symlinkSync, writeFileSync } = require('fs');
  const fsp = require('fs/promises');
  const { ContentError, ContentStore } = require('../src/content-store');
  const { Files } = require('../src/files');

  const dir = temporaryDirectory('clideck-next-files-fix-');
  try {
    const binPath = join(dir, 'binary.unknownext');
    writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02, 0xff]));
    const store = new ContentStore();
    await assert.rejects(
      () => store.addOpenFile('s1', binPath),
      (err) => err instanceof ContentError && err.status === 415,
    );

    const files = new Files();
    const textPath = join(dir, 'note.txt');
    const subDir = join(dir, 'sub');
    mkdirSync(subDir);
    writeFileSync(textPath, 'hello');
    symlinkSync(textPath, join(dir, 'file-link'));
    symlinkSync(subDir, join(dir, 'dir-link'));
    symlinkSync(join(dir, 'missing'), join(dir, 'broken-link'));

    const listed = await files.request({ action: 'list', path: dir, showHidden: false });
    const byName = Object.fromEntries(listed.entries.map((entry) => [entry.name, entry]));
    assert.equal(byName['file-link'].kind, 'link');
    assert.equal(byName['file-link'].size, 5);
    assert.equal(byName['dir-link'].kind, 'directory');
    assert.equal(byName['broken-link'].kind, 'link');

    // The owner-restore (EPERM) branch of save is covered in test/fork/files-save-chown.test.js.
    const read = await files.request({ action: 'read', path: textPath });
    const saved = await files.request({ action: 'save', path: textPath, text: 'updated', revision: read.revision });
    assert.equal(saved.path, textPath);

    // move handles EXDEV by copying + unlinking for regular files, and rejects folders cleanly.
    const dest = join(dir, 'dest');
    mkdirSync(dest);
    const origRename = fsp.rename;
    fsp.rename = async () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); };
    try {
      const moved = await files.request({ action: 'move', path: textPath, destination: dest });
      assert.equal(moved.path, join(dest, 'note.txt'));
      assert.equal((await files.request({ action: 'read', path: moved.path })).text, 'updated');
      await assert.rejects(
        () => files.request({ action: 'move', path: subDir, destination: dest }),
        (err) => err.code === 'EXDEV',
      );
    } finally {
      fsp.rename = origRename;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- merged from save.test.js (the keep-list cut); wrapped in a function so its helpers stay private. ----
(() => {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const { mkdtempSync, readFileSync, rmSync } = require('fs');
  const { tmpdir } = require('os');
  const { join } = require('path');
  const { SessionPersistence } = require('../src/persistence');
  const { HeadlessServer } = require('../src/server');

  function fakeSession(id = 'saved-session') {
    return {
      id,
      provider: { id: 'shell' },
      name: 'Before save',
      cwd: '/tmp/saved-project',
      cols: 100,
      rows: 30,
    };
  }

  function waitFor(events, predicate, timeoutMs = 1000) {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const interval = setInterval(() => {
        const event = events.find(predicate);
        if (!event) return;
        clearInterval(interval);
        clearTimeout(timeout);
        resolve(event);
      }, 5);
      const timeout = setTimeout(() => {
        clearInterval(interval);
        reject(new Error('timed out waiting for saved signal'));
      }, timeoutMs);
    });
  }

  test('auto-save cadence flushes state and broadcasts a saved signal', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'clideck-next-auto-save-'));
    const server = new HeadlessServer({
      port: 0,
      dataDir,
      persistenceDebounceMs: 10_000,
      autoSaveMs: 20,
      now: () => 'auto-save-time',
    });
    const events = [];
    server.broadcast = (event) => events.push(event);
    try {
      await server.listen();
      const session = fakeSession();
      server.persistence.register(session);
      server.persistence.update(session.id, { name: 'After cadence' });
      assert.deepEqual(await waitFor(events, (event) => event.type === 'sessions.saved'), {
        type: 'sessions.saved',
        success: true,
        reason: 'auto',
        savedAt: 'auto-save-time',
        count: 1,
      });
      const stored = JSON.parse(readFileSync(server.persistence.registryPath, 'utf8'));
      assert.equal(stored[0].name, 'After cadence');
    } finally {
      await server.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('graceful shutdown flushes pending state and broadcasts its final save', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'clideck-next-shutdown-save-'));
    const server = new HeadlessServer({
      port: 0,
      dataDir,
      persistenceDebounceMs: 10_000,
      autoSaveMs: 0,
      now: () => 'shutdown-save-time',
    });
    const events = [];
    server.broadcast = (event) => events.push(event);
    try {
      await server.listen();
      const session = fakeSession();
      server.persistence.register(session);
      server.persistence.update(session.id, { name: 'Saved on shutdown' });
      await server.close();
      assert.deepEqual(events.at(-1), {
        type: 'sessions.saved',
        success: true,
        reason: 'shutdown',
        savedAt: 'shutdown-save-time',
        count: 1,
      });

      const restored = new SessionPersistence({ dataDir });
      assert.equal(restored.get(session.id).name, 'Saved on shutdown');
      restored.close();
    } finally {
      await server.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
})();
