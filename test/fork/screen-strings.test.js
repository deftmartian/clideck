'use strict';
// The server-side screen must consume string escape sequences instead of printing their payload.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Screen } = require('../../src/screen');
const { hasInputPrompt } = require('../../src/claude-screen');

function render(data) {
  const screen = new Screen(80, 10);
  screen.write(data);
  return screen.lines().filter(line => line.trim());
}

test("Claude Code's kitty graphics query (APC) leaves the input prompt bare", () => {
  const lines = render('────\r\n❯ \x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\r\n────\r\n  ⏵⏵ accept edits on\r\n');
  assert.deepEqual(lines.filter(line => line.startsWith('❯')), ['❯']);
  assert.equal(hasInputPrompt(lines), true);
});

test('DCS, PM and SOS strings are consumed up to ST', () => {
  assert.deepEqual(render('a\x1bP>|xterm(1)\x1b\\b\x1b^private\x1b\\c\x1bXsos\x1b\\d'), ['abcd']);
});

test('a string split across writes is still consumed', () => {
  const screen = new Screen(80, 4);
  for (const part of ['x\x1b_Gi=1;', 'AAAA\x1b', '\\y']) screen.write(part);
  assert.deepEqual(screen.lines().filter(line => line.trim()), ['xy']);
});

test('charset designations print nothing', () => {
  assert.deepEqual(render('\x1b(Bplain\x1b)0text\x1b[m'), ['plaintext']);
});

test('OSC still ends on BEL or ST, and CSI is unchanged', () => {
  assert.deepEqual(render('\x1b]0;title\x07a\x1b]8;;http://x\x1b\\b\x1b[1mc'), ['abc']);
});

test("Claude's faint placeholder does not count as typed input", () => {
  const { hasSettledPrompt } = require('../../src/claude-screen');
  const screen = new Screen(80, 10);
  screen.write('────\r\n\x1b[39m❯ \x1b[2mTry "how do I log an error?"\r\n\x1b[22m────\r\n');
  assert.equal(hasInputPrompt(screen.lines()), false, 'the plain text view still shows the placeholder');
  assert.equal(hasInputPrompt(screen.linesWithoutFaint()), true);
  assert.equal(hasSettledPrompt(screen.lines(), screen.linesWithoutFaint()), true);
  screen.write('\x1b[2;3Hhello\x1b[K');
  assert.equal(hasInputPrompt(screen.linesWithoutFaint()), false, 'typed text (normal intensity) is input');
});

test('a faint busy hint still blocks a settled prompt', () => {
  const { hasSettledPrompt } = require('../../src/claude-screen');
  const screen = new Screen(80, 10);
  screen.write('❯ \r\n\x1b[2m  esc to interrupt\x1b[22m\r\n');
  assert.equal(hasSettledPrompt(screen.lines(), screen.linesWithoutFaint()), false);
});

test('SGR parsing: extended colours do not toggle faint; 0, 22 and empty reset it', () => {
  const screen = new Screen(80, 6);
  screen.write('\x1b[38;2;2;2;2ma\x1b[48;5;2mb\x1b[38:2::2:2:2mc\r\n');
  screen.write('\x1b[2md\x1b[me\x1b[2mf\x1b[0mg\x1b[1;2mh\x1b[22mi\r\n');
  assert.deepEqual(screen.linesWithoutFaint().filter(Boolean), ['abc', ' e g i']);
});

test('unterminated or BEL-ended strings cannot swallow later output', () => {
  assert.deepEqual(render('a\x1b_Gfoo\x1b[1mb'), ['ab'], 'a new ESC sequence ends the string');
  assert.deepEqual(render('a\x1b_Gx\x07b'), ['ab'], 'BEL ends it');
  assert.deepEqual(render('a\x1bPq\x18b\x1b]0;t\x1ac'), ['abc'], 'CAN and SUB abort it');
});

test('private-marker SGR and resets never latch faint', () => {
  const screen = new Screen(80, 6);
  screen.write('\x1b[>4;2m\x1b[?4;2ma\x1b[2mb\x1bcc\x1b[2md\x1b[!pe');
  assert.deepEqual(screen.linesWithoutFaint().filter(Boolean), ['a c e'], 'only b and d were faint');
});

test('only Claude reads the faint-free view; other providers keep their faint idle markers', () => {
  const gemini = require('../../src/gemini-screen');
  const screen = new Screen(80, 8);
  screen.write('\x1b[2m > Type your message or @path/to/file\x1b[22m\r\n');
  assert.equal(gemini.hasInputPrompt(screen.lines(), screen.linesWithoutFaint()), gemini.hasInputPrompt(screen.lines()));
});

test('kitty graphics replies are recognised as terminal reports, not typed input', async () => {
  const { isTerminalReply } = await import('../../public/js/terminal-replies.js');
  assert.equal(isTerminalReply('\x1b_Gi=31;OK\x1b\\'), true);
  assert.equal(isTerminalReply('\x1b_Gi=31;EINVAL:unsupported\x1b\\'), true);
  assert.equal(isTerminalReply('Gi=31'), false);
});

test('faint attributes do not leak across wide-cell overwrites, emoji wraps, or resize shrinks', () => {
  // Overwriting the continuation cell of a faint wide character clears faint on its leading cell.
  const overwrite = new Screen(20, 5);
  overwrite.write('\x1b[2m界\x1b[22m\x1b[1;2HX');
  assert.equal(overwrite.screen[0].faint?.has(0), false);
  assert.deepEqual(overwrite.linesWithoutFaint(), [' X']);

  // Wrapping a faint emoji presentation (\ufe0f) from cols - 1 moves its faint flag to next row col 0.
  const wrap = new Screen(20, 5);
  wrap.write(`${'a'.repeat(19)}\x1b[2m❤️\x1b[22mZ`);
  assert.equal(wrap.screen[0].faint?.has(19), false);
  assert.equal(wrap.screen[1].faint?.has(0), true);
  assert.deepEqual(wrap.linesWithoutFaint(), ['a'.repeat(19), ' Z']);

  // Shrinking clears faint indices >= cols and a split wide character at cols - 1.
  const shrink = new Screen(25, 5);
  shrink.write(`${'a'.repeat(19)}\x1b[2m界bc\x1b[22m`);
  shrink.resize(20, 5);
  assert.equal(shrink.screen[0].faint?.size || 0, 0);
  shrink.resize(25, 5);
  shrink.write('\x1b[1;20HXYZ');
  assert.deepEqual(shrink.linesWithoutFaint(), [`${'a'.repeat(19)}XYZ`]);
});

test('escape-string double ESC before ST and strict SGR parsing handle edge cases cleanly', () => {
  // ESC ESC \\ ends OSC/APC cleanly without printing a stray backslash.
  assert.deepEqual(render('a\x1b]0;title\x1b\x1b\\b\x1b_Gfoo\x1b\x1b\\c'), ['abc']);

  // Intermediate bytes before m (e.g. space) must not dispatch to applySgr,
  // and leading-zero extended colors (38;02;0;0;0m / 48;05;2m) must not toggle faint.
  const screen = new Screen(40, 5);
  screen.write('\x1b[2 ma\x1b[38;02;0;0;0mb\x1b[48;05;2mc\x1b[2md\x1b[22me');
  assert.deepEqual(screen.linesWithoutFaint().filter(Boolean), ['abc e']);
});
