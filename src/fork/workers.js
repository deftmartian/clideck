const { randomUUID } = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { mkdir, readdir, readFile, rm, stat, writeFile } = require('fs/promises');
const { basename, dirname, join, resolve, sep } = require('path');
const { resolveProject, unsuccessfulTurn } = require('../ask');
const { getProvider } = require('../providers');
const { createCustomCommandProvider } = require('../custom-command');
const { resolveLiveCaller } = require('../session-agents');

const exec = promisify(execFile);
// One global cap across all parent sessions, not a per-parent limit.
const MAX_WORKERS = 3;
// A worker closes at its first answer; only the answer payload then waits this long in engine memory for
// `clideck worker wait` before it is dropped.
const FINISHED_WORKER_TTL_MS = 30 * 60 * 1000;
const MAX_PROMPT = 256 * 1024;
const WORKTREE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The CLI prints `message` verbatim, so every refusal says what to do next.
const MESSAGES = {
  invalid_request: 'The spawn or worker request was malformed. Check the options with clideck --help.',
  unknown_caller: 'Run this command from a live CliDeck session (not a worker, not a saved session id).',
  recursive_spawn_forbidden: 'Workers cannot spawn workers. Do the task yourself or report back to your parent.',
  worker_limit: `At most ${MAX_WORKERS} workers can run at once across the engine. Collect or cancel one with clideck worker list, wait or cancel.`,
  command_unavailable: 'That --command-id is not an enabled CLI Agents command. Pick one from Settings, or use --preset or neither.',
  unsupported_provider: 'That provider cannot take asks, so it cannot be a worker. Use --preset claude, codex or another ask-capable provider.',
  missing_working_directory: 'No working folder to start the worker in. Pass --project, or run from a session that has one.',
  name_conflict: 'A session with that name already exists in the folder. Choose another --name.',
  unknown_worker: 'No worker with that id belongs to this session (it may have been collected, cancelled or expired). Run clideck worker list.',
};

function fail(error, extra = {}) {
  return { ok: false, error, ...(MESSAGES[error] && { message: MESSAGES[error] }), ...extra };
}

function workerMetadata(value = {}) {
  // Fork, side shells: the owning agent session rides the same metadata path as worker ownership.
  const side = typeof value.sideOf === 'string' && value.sideOf ? { sideOf: value.sideOf } : {};
  if (typeof value.spawnedBySessionId !== 'string' || !value.spawnedBySessionId) return side;
  return {
    ...side,
    spawnedBySessionId: value.spawnedBySessionId,
    ...(value.workerWorktree && { workerWorktree: String(value.workerWorktree) }),
  };
}

function canAskSession(caller, target, interruptExisting = false) {
  return !caller || target.spawnedBySessionId === caller.id || interruptExisting === true;
}

function parseSpawn(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const text = (key, max) => typeof value[key] === 'string' && value[key].trim()
    && value[key].length <= max && !value[key].includes('\0');
  if (!text('callerSessionId', 200) || !text('prompt', MAX_PROMPT)) return null;
  if (value.noProject !== true && !text('project', 200)) return null;
  if (value.noProject === true && value.project !== undefined) return null;
  if (value.name !== undefined && !text('name', 200)) return null;
  if (value.preset !== undefined && !text('preset', 100)) return null;
  if (value.commandId !== undefined && !text('commandId', 200)) return null;
  if (value.commandId !== undefined && value.preset !== undefined) return null;
  if (['wait', 'worktree', 'noProject'].some(k => value[k] !== undefined && typeof value[k] !== 'boolean')) return null;
  const timeoutMs = value.timeoutMs ?? 600_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3_600_000) return null;
  return { ...value, timeoutMs };
}


const git = (args, options = {}) => exec('git', args, { timeout: 15_000, maxBuffer: 256 * 1024, ...options });

// Removes a worker's checkout and its branch. Works from the worktree's own git dir, so it needs neither the
// original repository path nor the session row (both are gone by the time a finished worker is cleaned up).
async function removeWorktree(path, branch) {
  let commonDir = '';
  try { commonDir = (await git(['-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim(); } catch {}
  if (commonDir) {
    try { await git(['--git-dir', commonDir, 'worktree', 'remove', '--force', path]); } catch {}
    if (branch) { try { await git(['--git-dir', commonDir, 'branch', '-D', branch]); } catch {} }
  }
  await rm(path, { recursive: true, force: true }).catch(() => {});
  await rm(`${path}.json`, { force: true }).catch(() => {});   // its metadata (see worktrees())
  if (commonDir) { try { await git(['--git-dir', commonDir, 'worktree', 'prune']); } catch {} }
}

async function worktreeIsPristine(path, base) {
  try {
    const status = (await git(['-C', path, 'status', '--porcelain'])).stdout.trim();
    const head = (await git(['-C', path, 'rev-parse', 'HEAD'])).stdout.trim();
    return !status && head === base;
  } catch { return false; }
}

function waitUntilReady(session, timeoutMs) {
  return new Promise((resolve) => {
    const ready = () => !session.closed && session.sessionStarted && session.status === 'idle'
      && !session.turnOpen && !session.menu.length && !session.closeRequested;
    const finish = (result) => { clearTimeout(timer); clearInterval(poll); session.off('event', check); resolve(result); };
    const check = () => { if (session.closed) finish(false); else if (ready()) finish(true); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const poll = setInterval(check, 100);
    timer.unref?.();
    poll.unref?.();
    session.on('event', check);
    check();
  });
}

class WorkerManager {
  constructor(server, { finishedTtlMs = FINISHED_WORKER_TTL_MS } = {}) {
    this.server = server; this.reservations = 0; this.pending = new Set(); this.tasks = new Map(); this.finishedTtlMs = finishedTtlMs;
  }

  track(session, identity, worktree = null) {
    const task = {
      session,
      identity,
      worktree,
      callerSessionId: session.spawnedBySessionId,
      createdAt: session.createdAt || new Date().toISOString(),
      result: null,
      cancelled: false,
      closing: Promise.resolve(),
    };
    task.completion = new Promise(resolve => {
      task.finish = result => {
        if (task.result) return;
        task.result = result;
        session.off('event', onEvent);
        // Every worker is one-shot: close the PTY at its first answer so finished uncollected workers do not
        // hold agent processes in RAM; keep only the in-memory result payload for the collection window.
        if (!session.closed) task.closing = this.closeWorker(session).catch(() => {});
        if (!task.cancelled) {
          task.expiry = setTimeout(() => {
            this.tasks.delete(session.id);
            this.expireWorktree(task).catch(() => {});
          }, this.finishedTtlMs);
          task.expiry.unref?.();
        }
        resolve(result);
      };
      const onEvent = event => {
        if (event.type === 'agent.final') task.finish({ ok: true, answer: event.text });
        else if (event.type === 'turn.cancelled' || event.type === 'turn.failed') task.finish(unsuccessfulTurn(event.error));
        else if (event.type === 'session.closed') task.finish({ ok: false, error: 'target_closed' });
      };
      session.on('event', onEvent);
    });
    this.tasks.set(session.id, task);
    return task;
  }

  // Only a path this manager created may be removed: a persisted workerWorktree (for example from a restored
  // backup) is untrusted input.
  ownedWorktree(path) {
    if (typeof path !== 'string') return '';
    const parent = join(this.server.persistence.dataDir, 'worktrees');
    return dirname(path) === parent && WORKTREE_ID.test(basename(path)) ? path : '';
  }

  async removeOwnedWorktree(path) {
    const owned = this.ownedWorktree(path);
    if (owned) await removeWorktree(owned, `clideck/worker-${basename(owned)}`);
  }

  // An uncollected result that expires keeps its worktree only when the worker succeeded and changed something;
  // a failed or untouched worktree has nothing to review.
  async expireWorktree(task) {
    const wt = task.worktree;
    if (!wt) return;
    if (task.result?.ok && !await worktreeIsPristine(wt.path, wt.base)) return;
    await this.removeOwnedWorktree(wt.path);
  }

  // Why a kept worktree may or may not be removed. Every condition must hold; the first that fails is the reason.
  async removalVerdict(path, branch, { callerId, all, sessionCwds }) {
    let meta = null;
    try { meta = JSON.parse(await readFile(`${path}.json`, 'utf8')); } catch {}
    if (meta?.createdBy !== 'clideck-worker') return 'not created by a CliDeck worker (no metadata), so it is not touched';
    if (!all && meta.parent !== callerId) return 'belongs to another parent session (--all includes those)';
    if (this.pending.has(path)) return 'its worker is starting';
    const running = [...this.server.sessions.values()].some(s => !s.closed && s.workerWorktree === path)
      || [...this.tasks.values()].some(t => t.worktree?.path === path && !t.result);
    if (running) return 'its worker is still running';
    if (this.server.persistence.list().some(entry => entry.workerWorktree === path)) return 'a saved worker session can still resume in it';
    const inside = (cwd) => typeof cwd === 'string' && cwd && (resolve(cwd) === path || resolve(cwd).startsWith(path + sep));
    if (sessionCwds.some(inside)) return 'a session is working inside it';
    try {
      if ((await git(['-C', path, 'status', '--porcelain'])).stdout.trim()) return 'it has uncommitted changes';
      const common = (await git(['-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim();
      const ahead = Number((await git(['--git-dir', common, 'rev-list', '--count', `refs/heads/${branch}`, '--not',
        `--exclude=${branch}`, '--branches', '--tags', '--remotes', 'HEAD'])).stdout.trim());
      if (!Number.isInteger(ahead)) return 'could not inspect its branch';
      if (ahead > 0) return `its branch has ${ahead} commit${ahead === 1 ? '' : 's'} that no other branch or tag holds`;
    } catch { return 'could not inspect it with git'; }
    return '';
  }

  // Lists the worktrees under <dataDir>/worktrees, each with whether `--prune` would remove it and why not.
  // Pruning is the caller's own worktrees unless `all`, never touches a running, starting or dirty one, and
  // never discards commits that no other ref holds.
  async worktrees(callerId, { prune = false, all = false } = {}) {
    const root = join(this.server.persistence.dataDir, 'worktrees');
    let names = [];
    try { names = await readdir(root); } catch {}
    const worktrees = [];
    for (const name of names.filter(value => WORKTREE_ID.test(value)).sort()) {
      const path = join(root, name);
      const info = await stat(path).catch(() => null);
      if (!info?.isDirectory()) continue;
      const branch = `clideck/worker-${name}`;
      const sessionCwds = [...this.server.sessions.values()].filter(s => !s.closed).map(s => s.cwd)
        .concat(this.server.persistence.list().map(entry => entry.cwd));
      const reason = await this.removalVerdict(path, branch, { callerId, all, sessionCwds });
      const item = { path, branch, createdAt: info.birthtime?.toISOString?.() || info.mtime.toISOString(),
        state: reason ? 'kept' : 'removable', reason: reason || 'finished, clean, and every commit is on another ref' };
      if (prune && !reason) { await removeWorktree(path, branch); item.state = 'removed'; }
      worktrees.push(item);
    }
    return { ok: true, worktrees, pruned: worktrees.filter(item => item.state === 'removed').length };
  }

  async closeWorker(session) {
    session.removePersistenceOnClose = true;
    session.deleteTranscriptOnClose = true;
    session.close();
    await session.waitForClose();
  }

  async collect(task, timeoutMs) {
    let timer;
    const result = await Promise.race([
      task.completion,
      new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); timer.unref?.(); }),
    ]).finally(() => clearTimeout(timer));
    if (!result) return { ok: false, error: 'timeout', ...task.identity,
      message: `Worker is still running. Collect its answer with clideck worker wait ${task.session.id}; stop it with clideck worker cancel ${task.session.id}.` };
    clearTimeout(task.expiry);
    this.tasks.delete(task.session.id);
    if (!task.session.closed) await this.closeWorker(task.session);
    else await task.closing;
    return { ...result, ...task.identity };
  }

  list(caller) {
    const now = Date.now();
    const workers = [];
    const seen = new Set();
    for (const entry of this.server.persistence.list()) {
      if (!entry.spawnedBySessionId || entry.spawnedBySessionId !== caller.entry.id) continue;
      seen.add(entry.id);
      const liveSession = this.server.sessions.get(entry.id);
      const running = Boolean(liveSession && !liveSession.closed);
      const task = this.tasks.get(entry.id);
      const created = Date.parse(entry.createdAt || '');
      let collection = 'unavailable';
      if (task && !task.result) collection = 'pending';
      else if (task?.result) collection = 'ready';
      const state = task?.result
        ? 'finished'
        : running
          ? (task ? 'working' : (liveSession.status === 'idle' && !liveSession.turnOpen ? 'idle' : 'working'))
          : 'dormant';
      workers.push({
        sessionId: entry.id,
        name: entry.name || '',
        parentSessionId: entry.spawnedBySessionId,
        createdAt: entry.createdAt || null,
        ageMs: Number.isFinite(created) ? Math.max(0, now - created) : null,
        state,
        collection,
        live: running,
      });
    }
    for (const [sessionId, task] of this.tasks) {
      if (seen.has(sessionId) || !task.result || task.callerSessionId !== caller.entry.id) continue;
      const created = Date.parse(task.createdAt || '');
      workers.push({
        sessionId,
        name: task.identity.name || '',
        parentSessionId: task.callerSessionId,
        createdAt: task.createdAt || null,
        ageMs: Number.isFinite(created) ? Math.max(0, now - created) : null,
        state: 'finished',
        collection: 'ready',
        live: false,
      });
    }
    return {
      ok: true,
      workers,
      restart: 'Pending result collection stays in this engine process. After a restart a retained worker remains saved, collection is unavailable, and listing does not stop it or reuse a user session. Resume the parent only when you still need that conversation; workers are not relaunched by listing.',
    };
  }

  async control(request) {
    if (!request || !['status', 'wait', 'cancel', 'list', 'worktrees'].includes(request.action)
      || typeof request.callerSessionId !== 'string') return fail('invalid_request');
    const perWorker = !['list', 'worktrees'].includes(request.action);
    if (perWorker && typeof request.sessionId !== 'string') return fail('invalid_request');
    const timeoutMs = request.timeoutMs ?? 600_000;
    if (request.action === 'wait' && (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3_600_000)) {
      return fail('invalid_request');
    }
    const entries = this.server.persistence.list();
    let caller = resolveLiveCaller(entries, this.server.sessions, request.callerSessionId);
    if (!caller && !perWorker) {
      const entry = entries.find((value) => value.id === request.callerSessionId);
      // A dormant parent may inspect its own workers after restart. Workers
      // themselves, and every user session that is not the caller, stay hidden.
      if (entry && !entry.spawnedBySessionId) caller = { entry, session: null };
    }
    if (!caller) return fail('unknown_caller');
    if (!perWorker) {
      if (caller.entry.spawnedBySessionId) return fail('unknown_caller');
      return request.action === 'list' ? this.list(caller)
        : this.worktrees(caller.entry.id, { prune: request.prune === true, all: request.all === true });
    }
    const session = this.server.sessions.get(request.sessionId);
    const task = this.tasks.get(request.sessionId);
    const liveOwned = Boolean(session && !session.closed && session.spawnedBySessionId === caller.entry.id);
    const retainedOwned = Boolean(task?.result && task.callerSessionId === caller.entry.id);
    if (!liveOwned && !retainedOwned) return fail('unknown_worker');
    if (request.action === 'cancel') {
      if (task) task.cancelled = true;
      if (liveOwned) await this.closeWorker(session);
      if (task) {
        clearTimeout(task.expiry);
        this.tasks.delete(request.sessionId);
      }
      // Cancelling abandons the work, so its worktree and branch go too (a finished, collected worker keeps them).
      await this.removeOwnedWorktree(task?.worktree?.path || session?.workerWorktree);
      return { ok: true, sessionId: request.sessionId, state: 'cancelled' };
    }
    if (!task) return { ok: false, error: 'result_unavailable',
      message: 'No pending worker result in this engine. Open the session to inspect its saved conversation.' };
    if (request.action === 'status') return { ok: true, ...task.identity,
      state: task.result ? 'finished' : 'working' };
    return this.collect(task, timeoutMs);
  }

  async spawn(raw) {
    const request = parseSpawn(raw);
    if (!request) return fail('invalid_request');
    const server = this.server;
    const caller = resolveLiveCaller(server.persistence.list(), server.sessions, request.callerSessionId);
    if (!caller) return fail('unknown_caller');
    if (caller.entry.spawnedBySessionId) return fail('recursive_spawn_forbidden');
    // Finished workers only hold an answer for collection; they do not occupy a slot.
    const active = [...server.sessions.values()]
      .filter(s => s.spawnedBySessionId && !s.closed && !this.tasks.get(s.id)?.result).length;
    if (active + this.reservations >= MAX_WORKERS) return fail('worker_limit');
    const project = request.noProject ? null : resolveProject(server.configStore.get().projects, request.project);
    if (project?.error) return fail(project.error);
    const customCommand = request.commandId ? server.getCustomCommand(request.commandId) : null;
    if (request.commandId && !customCommand) return fail('command_unavailable');
    const providerId = customCommand?.providerId || (request.preset === 'claude' ? 'claude-code' : request.preset || caller.entry.provider);
    const provider = customCommand ? createCustomCommandProvider(customCommand)
      : request.preset ? getProvider(providerId) : caller.session.provider;
    const inheritCommand = !request.commandId && !request.preset;
    if (!provider?.supportsAsk) return fail('unsupported_provider');
    let cwd = project?.project?.path || project?.project?.cwd || caller.entry.cwd;
    if (!cwd) return fail('missing_working_directory');
    const name = request.name?.trim() || `Worker ${randomUUID().slice(0, 8)}`;
    const projectId = project?.project?.id || null;
    if (server.findNameConflict(name, { cwd, projectId })) return fail('name_conflict');
    this.reservations++;
    let session;
    let workerWorktree;
    let workerBranch;
    let workerBase;
    let pendingPath = '';
    const repoCwd = cwd;
    const cleanupWorktree = async () => {
      if (workerWorktree) await removeWorktree(workerWorktree, workerBranch);
      else if (pendingPath) await rm(`${pendingPath}.json`, { force: true }).catch(() => {});   // `git worktree add` failed
    };
    const deadline = Date.now() + request.timeoutMs;
    try {
      if (request.worktree) {
        const id = randomUUID();
        const parent = join(server.persistence.dataDir, 'worktrees');
        await mkdir(parent, { recursive: true });
        const targetWorktree = join(parent, id);
        const branch = `clideck/worker-${id}`;
        // Counted as in use from here until the session exists, so a prune cannot take a starting worker's checkout.
        pendingPath = targetWorktree;
        this.pending.add(targetWorktree);
        await writeFile(`${targetWorktree}.json`, JSON.stringify({ version: 1, createdBy: 'clideck-worker', parent: caller.entry.id,
          branch, createdAt: new Date().toISOString() }), { mode: 0o600 });
        await exec('git', ['worktree', 'add', '-b', branch, targetWorktree, 'HEAD'],
          { cwd: repoCwd, timeout: Math.min(30_000, request.timeoutMs), maxBuffer: 256 * 1024 });
        workerWorktree = targetWorktree;
        workerBranch = branch;
        workerBase = (await git(['-C', targetWorktree, 'rev-parse', 'HEAD'])).stdout.trim();
        cwd = workerWorktree;
      }
      if (caller.session.closed || caller.session.closeRequested) throw new Error('Caller closed before worker launch.');
      if (Date.now() >= deadline) throw new Error('Worker setup timed out.');
      if (server.findNameConflict(name, { cwd, projectId })) throw new Error('Worker name was taken during setup.');
      // Only this server-owned path can assign worker ownership; browser input cannot spoof it.
      session = server.startSession({
        provider, command: customCommand?.command || (inheritCommand ? caller.session.command : server.commands[providerId]), name, cwd, projectId,
        commandId: customCommand?.id || (inheritCommand ? caller.entry.commandId : undefined),
        commandLabel: customCommand?.label || (inheritCommand ? caller.entry.commandLabel : undefined),
        cols: caller.session.cols, rows: caller.session.rows, port: server.port,
        providerOptions: server.providerLaunchOptions(providerId),
        spawnedBySessionId: caller.entry.id, workerWorktree,
      }, true, {}, true);
    } catch (error) {
      await cleanupWorktree();
      return { ok: false, error: 'spawn_failed', message: error.message };
    } finally {
      this.reservations--;
      if (pendingPath) this.pending.delete(pendingPath);
    }
    const identity = { sessionId: session.id, name,
      ...(workerWorktree && { worktree: workerWorktree, branch: workerBranch }) };
    if (!await waitUntilReady(session, Math.max(1, Math.min(60_000, deadline - Date.now())))) {
      await this.closeWorker(session);
      await cleanupWorktree();
      return fail('worker_not_ready', { ...identity,
        message: `Worker ${session.id} did not become ready, so it was stopped and no prompt was sent. Try clideck spawn again.` });
    }
    const task = this.track(session, identity, workerWorktree && { path: workerWorktree, branch: workerBranch, base: workerBase });
    const text = `Dedicated CliDeck worker. Do only this bounded task. Do not spawn workers.\n\n${request.prompt}`;
    const result = server.askCoordinator.ask(session, text, Math.max(1, deadline - Date.now()),
      { fromId: caller.entry.id, fromName: caller.entry.name });
    // Ask keeps its reservation until the actual final event, even after its caller times out.
    result.then(value => {
      if (value.error !== 'timeout') task.finish(value);
    }).catch(error => {
      task.finish({ ok: false, error: error?.code || 'worker_failed' });
    });
    if (!request.wait) {
      task.completion.then(value => {
        if (!value.ok && !task.cancelled) server.broadcastSessionError(session.id, {
          code: value.error, operation: 'session.spawn', message: `Worker ended without a result: ${value.error}`,
        });
      }).catch(() => {});
    }
    if (request.wait) return this.collect(task, Math.max(1, deadline - Date.now()));
    return { ok: true, ...identity };
  }
}

module.exports = { WorkerManager, canAskSession, workerMetadata, parseSpawn, MAX_WORKERS };
