'use strict';
// Fork shell-resume helpers extracted from src/server.js.
const { readlinkSync, statSync } = require('fs');
const { homedir } = require('os');
const { sweepSideShells } = require('./side-shells');

function isDirectory(path) {
  try { return Boolean(path) && statSync(path).isDirectory(); } catch { return false; }
}

// Where the shell last was, then where it was created, then home if both folders are gone.
function shellResumeCwd(entry) {
  if (isDirectory(entry.shellCwd)) return entry.shellCwd;
  if (isDirectory(entry.cwd)) return entry.cwd;
  return homedir();
}

// A resumed shell is a new process, so show what the old one printed above a marker instead of a
// blank screen. The bytes are already in the persisted history; only the marker is appended there.
function seedShellHistory(server, session) {
  const history = server.persistence.historyTail(session.id);
  if (!history) return;
  const at = new Date().toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const home = homedir();
  const where = session.cwd === home || session.cwd.startsWith(`${home}/`) ? `~${session.cwd.slice(home.length)}` : session.cwd;
  const marker = `\r\n\x1b[2m── shell restarted ${at} in ${where} ──\x1b[0m\r\n`;
  // Leave any full-screen app, mouse mode or hidden cursor the old process left behind. Only leave the
  // alternate screen if the history ended inside it: ?1049l also restores a saved cursor position.
  const screens = [...history.matchAll(/\x1b\[\?(?:1049|1047|47)([hl])/g)];
  const inAlternate = screens.at(-1)?.[1] === 'h';
  const reset = `${inAlternate ? '\x1b[?1049l' : ''}\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?25h\x1b[0m`;
  server.forkTransport.output(session, history + reset + marker, { replay: true });
  server.persistence.appendHistory(session.id, reset + marker);
}

function recordShellCwd(server, session) {
  const pid = session.terminal?.pid;
  if (!pid || process.platform !== 'linux') return;
  let cwd;
  try { cwd = readlinkSync(`/proc/${pid}/cwd`); } catch { return; }
  if (cwd && server.persistence.get(session.id)?.shellCwd !== cwd) server.persistence.update(session.id, { shellCwd: cwd });
}

// Plain shells cannot be resumed like agent conversations; start the ones that were still running
// when the engine stopped (reboot, service restart) so they are back where they were.
function resumeShellsOnStart(server) {
  sweepSideShells(server, server.configStore.get().resumeShellsOnStart !== false);   // fork: no orphan ever resumes
  if (server.configStore.get().resumeShellsOnStart === false) return [];
  const started = [];
  for (const entry of server.persistence.list()) {
    if (entry.provider !== 'shell' || entry.commandId || !entry.resumeOnStart || server.sessions.has(entry.id)) continue;
    if (server.resumeSession(entry.id)) started.push(entry.id);
  }
  return started;
}

module.exports = {
  isDirectory,
  recordShellCwd,
  resumeShellsOnStart,
  seedShellHistory,
  shellResumeCwd,
};
