// IT — the connection banner: "offline" gives way to "connecting" once the browser is online again, a diagnosis
// stays on screen across retries, and while the engine looks stale the engine banner speaks alone.
import assert from 'node:assert/strict';
import { installFakeDom } from './fakedom.mjs';

installFakeDom();
const nav = { onLine: false };
Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true });
const { connectionStatus } = await import('../public/js/connection-status.js');

let pass = 0;
const ok = (condition, name) => { assert.ok(condition, name); pass++; console.log('  ok   ' + name); };
const banner = () => document.querySelector('.connection-status');
const text = () => banner().textContent;

connectionStatus('offline', () => {});
ok(!banner().hidden && /offline/i.test(text()), 'offline is shown');
connectionStatus('connecting', () => {});
ok(/offline/i.test(text()), 'while the browser is still offline, a retry does not replace it');
nav.onLine = true;
connectionStatus('connecting', () => {});
ok(/Connecting/.test(text()), 'once the browser is online again the retry shows as connecting');
connectionStatus('unavailable', () => {});
connectionStatus('connecting', () => {});
ok(/Unable to reach/.test(text()), 'a diagnosis stays on screen across retries');
connectionStatus('stale', () => {});
ok(banner().hidden, 'a stale engine is explained by the engine banner, so this one hides');
connectionStatus('connected', () => {});
ok(banner().hidden, 'connected hides it');

console.log(`\n${pass}/${pass} connection status checks passed`);
process.exit();
