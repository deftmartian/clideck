const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { shellQuote } = require('../../src/fork/shell-quote');
const { createClaudeSettings, removeClaudeSettings } = require('../../src/claude-settings');
const { createGeminiSettings, removeGeminiSettings } = require('../../src/gemini-settings');

// The arguments a POSIX shell would pass to a command line, one per element.
const shellWords = (line) => execFileSync('sh', ['-c', `f() { for a; do printf '%s\\0' "$a"; done; }; f ${line}`], { encoding: 'utf8' })
  .split('\0').slice(0, -1);

const hostile = ['http://127.0.0.1:1/$(touch /nonexistent/pwned)', 'it\'s "quoted" `id` $HOME', 'a b\\c'];

test('shellQuote makes any value one literal shell word', () => {
  for (const value of hostile) assert.deepEqual(shellWords(shellQuote(value, 'linux')), [value]);
  assert.equal(shellQuote('C:\\x y', 'win32'), '"C:\\\\x y"');
});

test('Claude hook and status-line commands pass the server URL as one literal word', (t) => {
  for (const url of hostile) {
    const path = createClaudeSettings(4000, 'sess', url);
    t.after(() => removeClaudeSettings(path));
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    for (const command of [settings.hooks.Stop[0].hooks[0].command, settings.statusLine.command]) {
      const words = shellWords(command);
      assert.equal(words.at(-1), url);
      assert.equal(words.length, 6);
    }
  }
});

test('Gemini hook command passes the guide path and server URL as literal words', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-gemini-quote-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = createGeminiSettings(4000, 'sess', join(dir, 'absent.json'), 'guide', hostile[1]);
  t.after(() => removeGeminiSettings(settings));
  const command = JSON.parse(readFileSync(settings.path, 'utf8')).hooks.SessionStart[0].hooks[0].command;
  const words = shellWords(command);
  assert.equal(words.at(-1), hostile[1]);
  assert.equal(words.at(-2), settings.guidePath);
});

test('malformed system Gemini settings do not stop the launch', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-gemini-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cases = [
    { hooks: { SessionStart: 'nope', BeforeAgent: { a: 1 }, AfterAgent: [null, { hooks: 7 }] }, hooksConfig: { disabled: 'x' } },
    { hooks: 'not an object' },
    [],
    null,
  ];
  for (const [index, source] of cases.entries()) {
    const file = join(dir, `${index}.json`);
    writeFileSync(file, JSON.stringify(source));
    const settings = createGeminiSettings(4000, 'sess', file);
    const saved = JSON.parse(readFileSync(settings.path, 'utf8'));
    assert.equal(saved.hooks.SessionStart.length, 1);
    assert.equal(saved.hooksConfig.enabled, true);
    removeGeminiSettings(settings);
  }
});
