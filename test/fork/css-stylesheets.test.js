// Fork: stylesheet layout (D-17). app.css is upstream's file untouched; the fork stylesheet loads last and
// carries every override. A mismatch here means a fork edit landed in app.css (a rebase conflict) or fork.css
// stopped loading last.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('crypto');
const { readFileSync } = require('fs');
const { join } = require('path');
const pub = (path) => readFileSync(join(__dirname, '../../public', path), 'utf8');

// sha256 of public/css/app.css at upstream 2.10.0.
const UPSTREAM_APP_CSS = 'dc175afd0671d52c14c87448a26ae348f2853e86eaa117ecdc09b85c2feceb43';

test('app.css is byte-identical to upstream', () => {
  assert.equal(createHash('sha256').update(readFileSync(join(__dirname, '../../public/css/app.css'))).digest('hex'), UPSTREAM_APP_CSS);
});

test('fork.css is the last stylesheet in index.html', () => {
  const links = [...pub('index.html').matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]);
  assert.equal(links.at(-1), '/css/fork.css');
  assert.ok(links.indexOf('/css/app.css') < links.indexOf('/css/fork.css'));
});

test('no stylesheet references an undefined --line token or a literal status colour', () => {
  for (const file of ['fork.css', 'fork-mobile.css', 'files.css', 'fork-groups.css', 'fork-code-view.css', 'fork-files-dock.css']) {
    const css = pub(`css/${file}`);
    assert.doesNotMatch(css, /var\(--line\b/, file);
    assert.doesNotMatch(css, /#73ba91|#dfad54|#d87560/i, file);
  }
});

test('the folder picker marks dot-folders .is-dot, not the global .hidden utility', () => {
  const js = pub('js/ui/folder-picker.js');
  assert.match(js, /" is-dot"/);
  assert.doesNotMatch(js, /" hidden"/);
});
