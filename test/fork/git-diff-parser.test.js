'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const vm = require('vm');

function loadParser() {
  const html = readFileSync(join(__dirname, '..', '..', 'plugins', 'git-diff', 'public', 'index.html'), 'utf8');
  const start = html.indexOf('function unquoteGitPath(');
  const end = html.indexOf('function renderDiff(', start);
  assert.ok(start > 0 && end > start, 'parseDiffFileName helpers found in git-diff index.html');
  const sandbox = { TextDecoder, TextEncoder };
  vm.runInNewContext(`${html.slice(start, end)}; this.parseDiffFileName = parseDiffFileName;`, sandbox);
  return sandbox.parseDiffFileName;
}

test('git-diff parseDiffFileName handles spaces, quotes, UTF-8 octals, deletes, renames and binary diffs', () => {
  const parse = loadParser();

  assert.equal(
    parse([
      'diff --git a/my folder/hello world.txt b/my folder/hello world.txt',
      'index 111..222 100644',
      '--- a/my folder/hello world.txt',
      '+++ b/my folder/hello world.txt',
    ].join('\n')),
    'my folder/hello world.txt',
  );

  assert.equal(
    parse([
      'diff --git "a/dir/caf\\303\\251 file.md" "b/dir/caf\\303\\251 file.md"',
      '--- "a/dir/caf\\303\\251 file.md"',
      '+++ "b/dir/caf\\303\\251 file.md"',
    ].join('\n')),
    'dir/café file.md',
  );

  assert.equal(
    parse([
      'diff --git a/old name.txt b/old name.txt',
      'deleted file mode 100644',
      '--- a/old name.txt',
      '+++ /dev/null',
    ].join('\n')),
    'old name.txt',
  );

  assert.equal(
    parse([
      'diff --git a/old path.js b/new path.js',
      'similarity index 100%',
      'rename from old path.js',
      'rename to new path.js',
    ].join('\n')),
    'new path.js',
  );

  assert.equal(
    parse([
      'diff --git a/assets/logo dark.png b/assets/logo dark.png',
      'Binary files a/assets/logo dark.png and b/assets/logo dark.png differ',
    ].join('\n')),
    'assets/logo dark.png',
  );
});
