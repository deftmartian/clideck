'use strict';
// Side shells (fork, split panes step 4). A side shell is a plain shell session OWNED by an agent session
// (`sideOf`): it starts in the parent's current folder and project, at most four per parent, and it closes with the
// parent. It is never a top-level session: browsers keep it out of the sidebar and selection, the engine keeps it
// out of `clideck agents` and name checks, and `clideck show` typed in it opens in the parent's tabs. Only a
// browser creates one (session.create with sideOf); there is no CLI or agent-guide path.
const { existsSync } = require('fs');
const { getProvider } = require('../providers');

const MAX_SIDE_SHELLS = 4;

function sideShellsOf(server, parentId) {
  return server.persistence.list().filter(entry => entry.sideOf === parentId);
}

function createSideShell(server, socket, message) {
  const parentId = typeof message.sideOf === 'string' ? message.sideOf : '';
  const fail = (code, error) => server.sendControlResult(socket, { type: 'session.create.result', success: false, code, sideOf: parentId, error });
  const parent = server.sessions.get(parentId);
  const entry = server.persistence.get(parentId);
  if (!parent || parent.closed || !entry) return fail('parent_not_live', 'A side shell needs a running agent session.');
  if (entry.sideOf) return fail('nested_side_shell', 'A side shell cannot have side shells of its own.');
  const live = sideShellsOf(server, parentId).filter(shell => { const s = server.sessions.get(shell.id); return s && !s.closed; });
  if (live.length >= MAX_SIDE_SHELLS) return fail('side_shell_limit', `At most ${MAX_SIDE_SHELLS} side shells per session.`);
  const cwd = entry.shellCwd && existsSync(entry.shellCwd) ? entry.shellCwd : entry.cwd;
  if (!existsSync(cwd)) return fail('folder_not_found', `The session's folder no longer exists: ${cwd}. A side shell starts there; restore it or choose another session.`);
  const provider = getProvider('shell');
  if (!provider) return fail('provider_unavailable', 'The shell provider is unavailable.');
  const used = new Set(sideShellsOf(server, parentId).map(shell => shell.name));
  let n = 1; while (used.has(`Shell ${n}`)) n++;
  try {
    return server.startSession({
      sideOf: parentId,
      provider,
      name: `Shell ${n}`,
      providerOptions: { ...server.providerLaunchOptions(provider.id), touchUi: message.touchUi === true },
      command: server.commands[provider.id],
      cwd,
      cols: message.cols,
      rows: message.rows,
      port: server.port,
      theme: message.theme,
      ...(Object.prototype.hasOwnProperty.call(entry, 'projectId') && { projectId: entry.projectId ?? null }),
    }, true);
  } catch (error) {
    return fail('spawn_failed', error.message || 'Could not start the side shell.');
  }
}

// The parent closed or was removed: its side shells close and their records go (a dormant side shell has no tab
// that could reach it). Only an engine stop keeps them, so they resume with the engine.
function closeSideShells(server, parentId) {
  for (const shell of sideShellsOf(server, parentId)) {
    const session = server.sessions.get(shell.id);
    if (session && !session.closed) {
      session.removePersistenceOnClose = true; session.deleteTranscriptOnClose = true;
      session.close();
    } else removeRecord(server, shell.id);
  }
}
function removeRecord(server, id) {
  if (!server.removeSessionState(id)) return;
  server.transcriptStore.delete(id);
  server.broadcast({ type: 'session.closed', sessionId: id, exitCode: null, signal: null });
}

// At start, before shells resume: drop side shells whose parent is gone, and any that will not resume (they
// were not running at shutdown, or shell resume is off). An orphan never resumes.
function sweepSideShells(server, resumeEnabled) {
  for (const entry of server.persistence.list()) {
    if (!entry.sideOf || server.sessions.has(entry.id)) continue;
    if (!server.persistence.get(entry.sideOf) || !entry.resumeOnStart || !resumeEnabled) removeRecord(server, entry.id);
  }
}

// The task manager names a side shell's processes after its agent session.
function sideShellLabel(server, entry) {
  if (!entry.sideOf) return entry.name;
  const parent = server.persistence.get(entry.sideOf);
  return parent ? `${parent.name || 'Session'} › ${entry.name}` : entry.name;
}

// `clideck show` from inside a side shell is the parent's preview.
function showOwner(server, caller) {
  if (!caller?.entry?.sideOf) return caller;
  const entry = server.persistence.get(caller.entry.sideOf);
  return entry ? { entry, session: server.sessions.get(entry.id) || caller.session } : caller;
}

module.exports = { MAX_SIDE_SHELLS, createSideShell, closeSideShells, showOwner, sideShellsOf, sweepSideShells, sideShellLabel };
