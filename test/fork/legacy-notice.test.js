const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { legacyDataNotice } = require('../../src/fork/legacy-notice');

test('a fresh default data directory with v1 data prints a notice; nothing else does', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'clideck-legacy-notice-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const defaultDataDir = join(home, '.clideck-next');
  const args = { dataDir: defaultDataDir, defaultDataDir, freshInstall: true, home };
  assert.equal(legacyDataNotice(args), null, 'no v1 folder');
  mkdirSync(join(home, '.clideck'));
  writeFileSync(join(home, '.clideck', 'sessions.json'), '[]');
  assert.match(legacyDataNotice(args), /v1 data in .*\.clideck\. .*does not import it.*UPGRADING\.md/);
  assert.equal(legacyDataNotice({ ...args, freshInstall: false }), null, 'an existing v2 directory');
  assert.equal(legacyDataNotice({ ...args, dataDir: join(home, 'elsewhere') }), null, 'an explicit --data-dir');
});
