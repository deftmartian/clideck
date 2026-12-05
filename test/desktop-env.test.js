const test = require('node:test');
const assert = require('node:assert/strict');
const { DESKTOP_KEYS, desktopEnvironment, parseManagerEnvironment, unquoteSystemdValue } = require('../src/desktop-env');

test('systemd environment values are unquoted the way show-environment prints them', () => {
  assert.equal(unquoteSystemdValue('plain'), 'plain');
  assert.equal(unquoteSystemdValue('"a \\"b\\" \\\\ \\$x \\`y"'), 'a "b" \\ $x `y');
  assert.equal(unquoteSystemdValue("'single quoted'"), 'single quoted');
  assert.equal(unquoteSystemdValue("$'tab\\there\\nline \\x41 \\101 \\\\ \\' \\a\\b\\f\\r\\v'"), "tab\there\nline A A \\ ' \x07\b\f\r\v");
  assert.equal(unquoteSystemdValue(undefined), '');
  assert.equal(unquoteSystemdValue('"'), '"');
});

test('only the desktop keys are read from the manager environment', () => {
  const stdout = [
    'DISPLAY=:1', 'WAYLAND_DISPLAY="wayland-0"', 'PATH=/secret/bin', 'SSH_AUTH_SOCK=$\'/run/user/1000/a\\x20b\'',
    '=novalue', 'XDG_SESSION_TYPE', 'garbage',
  ].join('\n');
  assert.deepEqual(parseManagerEnvironment(stdout), { DISPLAY: ':1', WAYLAND_DISPLAY: 'wayland-0', SSH_AUTH_SOCK: '/run/user/1000/a b' });
  assert.deepEqual(parseManagerEnvironment(''), {});
  assert.deepEqual(parseManagerEnvironment(null), {});
});

test('nothing is read off Linux, when disabled, or when the environment is already complete', () => {
  const never = () => assert.fail('must not query systemd');
  const complete = Object.fromEntries(DESKTOP_KEYS.map((key) => [key, 'x']));
  assert.deepEqual(desktopEnvironment({}, { platform: 'darwin', run: never, runAsync: never }), {});
  assert.deepEqual(desktopEnvironment({ CLIDECK_NO_DESKTOP_ENV: '1' }, { platform: 'linux', run: never, runAsync: never }), {});
  assert.deepEqual(desktopEnvironment(complete, { platform: 'linux', run: never, runAsync: never }), {});
});

// The cache is module state, so these steps run in order inside one test.
test('the manager environment is cached, refreshed asynchronously after 30 s, and never overrides the real one', () => {
  const linux = { platform: 'linux' };
  let asyncCalls = 0;
  let finish;
  const runAsync = (_cmd, _args, _options, callback) => { asyncCalls += 1; finish = callback; return { unref() {} }; };

  // First call with a display already present: no blocking read; empty now, filled when the async read lands.
  const base = { DISPLAY: ':0' };
  assert.deepEqual(desktopEnvironment(base, { ...linux, now: 1000, runAsync }), {});
  assert.equal(asyncCalls, 1);
  // A refresh already in flight is not started twice.
  assert.deepEqual(desktopEnvironment(base, { ...linux, now: 1000 + 31_000, runAsync }), {});
  assert.equal(asyncCalls, 1);
  finish(null, 'DISPLAY=:9\nWAYLAND_DISPLAY=wayland-1\nXDG_SESSION_TYPE=wayland\n');
  // The real DISPLAY wins; only keys the base lacks are filled.
  assert.deepEqual(desktopEnvironment(base, { ...linux, now: 2000, runAsync }), { WAYLAND_DISPLAY: 'wayland-1', XDG_SESSION_TYPE: 'wayland' });
  assert.equal(asyncCalls, 1, 'within 30 s the cache is used');

  // Past 30 s it refreshes in the background and keeps serving the old values; a failed refresh keeps them.
  assert.deepEqual(desktopEnvironment(base, { ...linux, now: 2000 + 30_001, runAsync }).XDG_SESSION_TYPE, 'wayland');
  assert.equal(asyncCalls, 2);
  finish(new Error('no systemd'), '');
  assert.equal(desktopEnvironment(base, { ...linux, now: 2000 + 30_002, runAsync }).XDG_SESSION_TYPE, 'wayland');

  // An injected synchronous runner replaces the cache at once; a failing one empties it.
  const ok = () => ({ status: 0, stdout: 'XDG_CURRENT_DESKTOP=KDE\n' });
  assert.deepEqual(desktopEnvironment({}, { ...linux, now: 5000, run: ok }), { XDG_CURRENT_DESKTOP: 'KDE' });
  const broken = () => ({ status: 1, stdout: 'DISPLAY=:3\n' });
  assert.deepEqual(desktopEnvironment({}, { ...linux, now: 5001, run: broken }), {});
  const missing = () => ({ error: new Error('ENOENT'), status: null });
  assert.deepEqual(desktopEnvironment({}, { ...linux, now: 5002, run: missing }), {});
});
