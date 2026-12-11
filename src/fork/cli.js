'use strict';
// Fork CLI commands (spawn, worker, config, changes). src/cli.js dispatches here and passes its own helpers,
// so upstream's cli.js carries one fork line instead of these commands.
const { resolve } = require('path');

const CHANGES_USAGE = 'Usage: clideck changes [--scope uncommitted|staged|unstaged|branch] [--base <ref>] [--commit <rev>] [--range <a>..<b> | <a>...<b>] [--repo <path>] [--file <path>] [--split] [--url <url>]';
const CHANGES_HELP = [
  CHANGES_USAGE,
  '',
  'Opens the Changes view of this session in the browser. Without --commit or --range it is the live view',
  '(--scope picks what to compare, --base the branch for the branch scope). --commit <rev> shows one commit',
  '(a merge against its first parent); --range a..b compares two commits, a...b what b adds since their merge',
  'base. Those open in a separate pinned tab that does not refresh. --repo picks the repository (default: the',
  'current folder); --file jumps to a file; --split asks to open it beside the terminal.',
  'Fails when no CliDeck browser window is connected.',
  '',
].join('\n');
const CHANGES_OPTIONS = { '--repo': 'repo', '--scope': 'scope', '--base': 'base', '--commit': 'commit', '--range': 'range', '--file': 'file' };
const CHANGES_SCOPES = ['uncommitted', 'staged', 'unstaged', 'branch'];

function create({ DEFAULT_TIMEOUT_MS, defaultUrl, oneLine, parseDuration, parseOptions,
  readStdin, requestJson, requireCaller, usage }) {
  // `clideck changes`: the arguments are checked here for a quick answer and again by the engine, which alone resolves
  // revisions and folders. Paths are made absolute against this process's folder, as `clideck show` does.
  async function runChanges(args, env, io) {
    const request = {};
    let url = defaultUrl(env);
    // A value is the next argument, unless that is an option (`--file --split` is a missing file name, not a file
    // called --split); `--file=--odd-name` passes such a value on purpose.
    const valueOf = (name, inline, i) => {
      if (inline !== undefined) { if (!inline) throw new Error(`${name} requires a value.`); return [inline, i]; }
      const next = args[i + 1];
      if (!next || next.startsWith('--') || next === '-h') throw new Error(`${name} requires a value.`);
      return [next, i + 1];
    };
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--help' || arg === '-h') return io.stdout.write(CHANGES_HELP);
      if (arg === '--split') { request.split = true; continue; }
      const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
      const name = eq > 0 ? arg.slice(0, eq) : arg, inline = eq > 0 ? arg.slice(eq + 1) : undefined;
      if (name === '--url') { [url, i] = valueOf(name, inline, i); continue; }
      // Own keys only: `constructor` or `__proto__` must not find Object.prototype's members.
      const key = Object.hasOwn(CHANGES_OPTIONS, name) ? CHANGES_OPTIONS[name] : undefined;
      if (!key) throw new Error(`Unknown changes argument: ${oneLine(arg, 60)}\n${CHANGES_USAGE}`);
      let value;
      [value, i] = valueOf(name, inline, i);
      if (key in request) throw new Error(`${name} was given twice.`);
      request[key] = value;
    }
    if (request.commit && request.range) throw new Error('Use either --commit or --range, not both.');
    if ((request.commit || request.range) && (request.scope || request.base)) throw new Error('--scope and --base choose the live view; --commit and --range open a fixed diff. Use one or the other.');
    if (request.scope && !CHANGES_SCOPES.includes(request.scope)) throw new Error(`--scope must be one of ${CHANGES_SCOPES.join(', ')}.`);
    if (request.base && request.scope && request.scope !== 'branch') throw new Error('--base applies to --scope branch only.');
    if (request.range && !/^(.+?)(\.{2,3})(.+)$/.test(request.range)) throw new Error('--range takes <a>..<b> or <a>...<b>.');
    const cwd = process.cwd();
    for (const key of ['repo', 'file']) if (request[key]) request[key] = resolve(cwd, request[key]);
    const body = await requestJson(url, '/api/changes/open', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      // Longer than the engine's worst case: the discovery ceiling, then several git calls of up to 15 s each.
      body: JSON.stringify({ sessionId: requireCaller(env), cwd, ...request }), timeoutMs: 60_000,
    });
    const what = body.request?.label || (body.request?.scope ? `${body.request.scope} changes` : 'changes');
    if (!body.delivered) throw new Error('No CliDeck browser window is connected, so the Changes view was not opened.\nHint: open CliDeck in a browser, then run this again.');
    io.stdout.write(`Opened ${oneLine(what, 120)} of ${oneLine(body.request?.repoName || 'the repository', 80)} in the Changes view.\n`);
  }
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

  return { spawn: runSpawn, worker: runWorker, config: runConfig, changes: runChanges };
}

function run(command, args, env, io, helpers) {
  return create(helpers)[command](args, env, io);
}

module.exports = { run };
