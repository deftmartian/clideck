'use strict';
// Fork: the test tree must stay visible to git. Upstream's .gitignore hides test/, test-ui/ and *.test.*; a rebase that
// adopts it silently stops tracking new fork tests (T-234). This fails when the fork's .gitignore loses its negations.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..', '..');
const inWorkTree = existsSync(join(root, '.git')) && spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root }).status === 0;

test('new test files in test/, test-ui/ and desktop/test/ are not ignored by git', { skip: !inWorkTree && 'not a git checkout' }, () => {
  for (const path of ['test/new.test.js', 'test/fork/new.test.js', 'test-ui/new-it.mjs', 'desktop/test/new.test.cjs', 'src/new.test.js']) {
    const answer = spawnSync('git', ['check-ignore', '-q', '--no-index', path], { cwd: root });
    assert.equal(answer.status, 1, `${path} must not be ignored (git check-ignore exit ${answer.status})`);
  }
});
