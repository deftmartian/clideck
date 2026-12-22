// Fork: the owner-restoring branch of saveText. The existing save test replaced fsp.chown, which saveText never
// calls (it chowns the open handle), so the EPERM branch was never reached. Here the temp file reports a different
// owner and the handle's chown is observed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { saveText, readText } = require('../../src/files');

async function withForeignOwner(t, chownError) {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-save-chown-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'note.txt');
  writeFileSync(path, 'before');
  const { revision } = await readText(path);
  const calls = [];
  const realOpen = fsp.open;
  fsp.open = async (...args) => {
    const handle = await realOpen(...args);
    if (!String(args[0]).endsWith('.tmp')) return handle;
    return new Proxy(handle, { get(target, key) {
      if (key === 'stat') return async () => ({ ...(await target.stat()), uid: target.uidOverride ?? 99999 });
      if (key === 'chown') return async (uid, gid) => { calls.push([uid, gid]); if (chownError) throw chownError; };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  };
  t.after(() => { fsp.open = realOpen; });
  return { path, revision, calls };
}

test('save keeps going when restoring the owner fails with EPERM, and tries to restore it', async (t) => {
  const f = await withForeignOwner(t, Object.assign(new Error('not permitted'), { code: 'EPERM' }));
  await saveText(f.path, 'after', f.revision);
  assert.equal(f.calls.length, 1, 'the owner restore ran');
  assert.equal(readFileSync(f.path, 'utf8'), 'after');
});

test('save fails and leaves the file alone when restoring the owner fails for another reason', async (t) => {
  const f = await withForeignOwner(t, Object.assign(new Error('disk'), { code: 'EIO' }));
  await assert.rejects(() => saveText(f.path, 'after', f.revision), { code: 'EIO' });
  assert.equal(f.calls.length, 1);
  assert.equal(readFileSync(f.path, 'utf8'), 'before');
});
