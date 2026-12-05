'use strict';
// Fork CLI commands (spawn, worker, config). src/cli.js dispatches here and passes its own helpers,
// so upstream's cli.js carries one fork line instead of these commands.

function create({ DEFAULT_TIMEOUT_MS, defaultUrl, oneLine, parseDuration, parseOptions,
  readStdin, requestJson, requireCaller, usage }) {
  async function runSpawn(args, env, io) {
    const request = {};
    let url = defaultUrl(env);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--help' || arg === '-h') return io.stdout.write(`${usage()}\n`);
      if (arg === '--wait') request.wait = true;
      else if (arg === '--worktree') request.worktree = true;
      else if (arg === '--no-project') request.noProject = true;
      else if (arg === '--timeout') {
        request.timeoutMs = parseDuration(args[++i]);
        if (!request.timeoutMs) throw new Error('Invalid timeout');
      } else if (arg === '--url') {
        url = args[++i]; if (!url) throw new Error('--url requires a value');
      } else {
        const key = { '--project': 'project', '-p': 'project', '--name': 'name', '-n': 'name',
          '--prompt': 'prompt', '-m': 'prompt', '--preset': 'preset', '--command-id': 'commandId' }[arg];
        if (!key || !args[i + 1]) throw new Error(`Invalid spawn argument: ${arg}`);
        request[key] = args[++i];
      }
    }
    if (request.noProject && request.project) throw new Error('Use either --project or --no-project, not both.');
    if (request.preset && request.commandId) throw new Error('Use either --preset or --command-id, not both.');
    request.callerSessionId = requireCaller(env);
    if (!request.prompt) request.prompt = await readStdin(io.stdin);
    const body = await requestJson(url, '/api/session/spawn', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request), timeoutMs: (request.timeoutMs || DEFAULT_TIMEOUT_MS) + 10_000,
    });
    // With --wait only the answer goes to stdout, so say where an isolated worker left its changes.
    if (request.wait && body.worktree) io.stderr.write(`Worktree: ${body.worktree} (branch ${body.branch})\n`);
    io.stdout.write(request.wait ? `${String(body.answer || '').trimEnd()}\n` : `${JSON.stringify(body)}\n`);
  }

  function formatAge(ms) {
    if (!Number.isInteger(ms) || ms < 0) return 'unknown';
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return `${hours}h`;
    return `${Math.floor(hours / 24)}d`;
  }

  function formatWorkers(body) {
    const lines = (body.workers || []).map((worker) => `${oneLine(worker.name || worker.sessionId)} | parent=${worker.parentSessionId} | age=${formatAge(worker.ageMs)} | state=${worker.state} | collection=${worker.collection} | id=${worker.sessionId}`);
    if (!lines.length) lines.push('No workers spawned by this session.');
    lines.push('Hint: collection pending means this engine can still collect the original answer. After a restart, collection is unavailable; open the saved conversation. This list does not stop workers or reuse user sessions.');
    return lines.join('\n');
  }

  function formatWorktrees(body, pruned) {
    const lines = (body.worktrees || []).map((item) => `${item.state} | branch=${item.branch} | ${item.path}\n  ${pruned || item.state !== 'removable' ? '' : 'would be removed by --prune: '}${item.reason}`);
    if (!lines.length) lines.push('No worker worktrees.');
    lines.push(pruned
      ? `Removed ${body.pruned} worktree${body.pruned === 1 ? '' : 's'} and their branches; the others were refused for the reasons above.`
      : 'Hint: this only lists. A kept worktree is a finished worker\'s checkout for you to review and merge. `clideck worker worktrees --prune` removes only your own removable ones.');
    return lines.join('\n');
  }

  async function runConfig(args, env, io) {
    const configUsage = 'Usage: clideck config <status|recover> [--json] [--url <url>]';
    if (args.includes('--help') || args.includes('-h')) {
      io.stdout.write(`${configUsage}\n`);
      return;
    }
    const [action, ...rest] = args;
    if (!['status', 'recover'].includes(action)) {
      throw new Error(configUsage);
    }
    const options = parseOptions(rest, env);
    if (options.help) {
      io.stdout.write(`${configUsage}\n`);
      return;
    }
    if (options.positional.length) throw new Error('Unexpected config arguments');
    const body = await requestJson(options.url, action === 'status' ? '/api/config/status' : '/api/config/recover', action === 'recover' ? {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    } : {});
    if (options.json) return io.stdout.write(`${JSON.stringify(body)}\n`);
    if (action === 'status') {
      io.stdout.write(body.recovery
        ? `${body.recovery.message}\n`
        : 'config.json loaded. Settings can be saved.\n');
      return;
    }
    io.stdout.write(body.recovered
      ? (body.preserved
        ? `Archived the original config and wrote a new default config.\nPreserved: ${body.preserved}\n`
        : 'Wrote a new default config.\n')
      : 'config.json did not need recovery.\n');
  }

  async function runWorker(args, env, io) {
    const workerUsage = 'Usage: clideck worker list [--json] [--url <url>] | clideck worker <status|wait|cancel> <session-id> [--timeout 10m] [--url <url>] | clideck worker worktrees [--prune [--all]] [--json] [--url <url>]';
    if (args.includes('--help') || args.includes('-h')) {
      io.stdout.write(`${workerUsage}\n`);
      return;
    }
    if (args[0] === 'list') {
      const options = parseOptions(args.slice(1), env);
      if (options.help) {
        io.stdout.write(`${workerUsage}\n`);
        return;
      }
      if (options.positional.length) throw new Error('Unexpected worker arguments');
      const body = await requestJson(options.url, '/api/session/worker', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'list', callerSessionId: requireCaller(env) }),
      });
      io.stdout.write(options.json ? `${JSON.stringify(body)}\n` : `${formatWorkers(body)}\n`);
      return;
    }
    if (args[0] === 'worktrees') {
      const prune = args.includes('--prune');
      const all = args.includes('--all');
      if (all && !prune) throw new Error('--all only applies to --prune.');
      const options = parseOptions(args.slice(1).filter((arg) => arg !== '--prune' && arg !== '--all'), env);
      if (options.help) {
        io.stdout.write(`${workerUsage}\n`);
        return;
      }
      if (options.positional.length) throw new Error('Unexpected worker arguments');
      const body = await requestJson(options.url, '/api/session/worker', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'worktrees', prune, all, callerSessionId: requireCaller(env) }),
      });
      io.stdout.write(options.json ? `${JSON.stringify(body)}\n` : `${formatWorktrees(body, prune)}\n`);
      return;
    }
    const [action, sessionId, ...rest] = args;
    if (!['status', 'wait', 'cancel'].includes(action) || !sessionId) {
      throw new Error(workerUsage);
    }
    const options = parseOptions(rest, env, { allowTimeout: true });
    if (options.help) {
      io.stdout.write(`${workerUsage}\n`);
      return;
    }
    if (options.positional.length) throw new Error('Unexpected worker arguments');
    const body = await requestJson(options.url, '/api/session/worker', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, sessionId, callerSessionId: requireCaller(env), timeoutMs: options.timeoutMs }),
      timeoutMs: options.timeoutMs + 10_000,
    });
    io.stdout.write(action === 'wait' ? `${String(body.answer || '').trimEnd()}\n` : `${JSON.stringify(body)}\n`);
  }

  return { spawn: runSpawn, worker: runWorker, config: runConfig };
}

function run(command, args, env, io, helpers) {
  return create(helpers)[command](args, env, io);
}

module.exports = { run };
