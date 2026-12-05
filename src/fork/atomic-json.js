'use strict';
// One atomic JSON writer for provider hook files: a temp file beside the target, the existing mode kept (0600 for
// a new file), then a rename, so a reader never sees a half-written file.
const { randomUUID } = require('crypto');
const { chmodSync, mkdirSync, renameSync, statSync, writeFileSync } = require('fs');
const { dirname } = require('path');

function writeAtomicJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  let mode = 0o600;
  try { mode = statSync(path).mode & 0o777; } catch {}
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode });
  try { chmodSync(temporary, mode); } catch {}
  renameSync(temporary, path);
}

module.exports = { writeAtomicJson };
