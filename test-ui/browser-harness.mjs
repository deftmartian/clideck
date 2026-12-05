// Shared harness for the real-browser lanes (test-ui/*-browser.mjs). Import it BEFORE anything that spawns a
// process: on load it scrubs the environment so a lane can never reach the maintainer's live engine or real
// home folder, and it resolves which browser engine the lane runs on.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium, firefox, webkit } from 'playwright-core';

// --- environment scrub (T-208) -------------------------------------------------------------------------------
// Browsers are located through PLAYWRIGHT_BROWSERS_PATH, so pin it to the real location before HOME moves.
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
for (const key of Object.keys(process.env)) if (key.startsWith('CLIDECK_') && key !== 'CLIDECK_PACKAGE_ROOT' && key !== 'CLIDECK_WEBKIT_EXECUTABLE') delete process.env[key];
const scratchHome = mkdtempSync(join(tmpdir(), 'clideck-lane-home-'));
Object.assign(process.env, { HOME: scratchHome, SHELL: '/bin/sh', HISTFILE: '/dev/null' });
process.on('exit', () => { try { rmSync(scratchHome, { recursive: true, force: true }); } catch {} });

// --- engine lookup (T-217) -----------------------------------------------------------------------------------
const engines = { chromium, firefox, webkit };
export const engineName = process.env.BROWSER || 'chromium';
if (!(engineName in engines)) throw new Error(`BROWSER must be one of ${Object.keys(engines).join(', ')}; got "${engineName}"`);
export const browserType = engines[engineName];
export const isChromium = engineName === 'chromium';
export const isFirefox = engineName === 'firefox';
/** Fail fast for a lane that only runs where its behaviour is real (for example Chromium-only touch emulation). */
export function requireEngines(...names) {
  if (!names.includes(engineName)) throw new Error(`this lane runs on ${names.join(' or ')}, not "${engineName}"`);
}
export function launchBrowser({ args = [] } = {}) {
  const options = { headless: true };
  if (isChromium) Object.assign(options, { args: ['--no-sandbox', ...args], ...(process.env.CHROMIUM_PATH && { executablePath: process.env.CHROMIUM_PATH }) });
  if (engineName === 'webkit' && process.env.CLIDECK_WEBKIT_EXECUTABLE) options.executablePath = process.env.CLIDECK_WEBKIT_EXECUTABLE;
  return browserType.launch(options);
}

// --- the engine under test ------------------------------------------------------------------------------------
export const root = process.env.CLIDECK_PACKAGE_ROOT || join(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
export const { HeadlessServer } = require(join(root, 'src/server'));
/** First-run overlays (welcome tour, tips) appear on a timer and cover the page; no lane but the tour's own wants them. */
export const ONBOARDED = { onboarding: { completed: true, seenTips: ['about-me', 'guided-tour'] } };
export function newServer(dir, options = {}) {
  const server = new HeadlessServer({ port: 0, dataDir: join(dir, 'data'), cwd: dir, requireProtocol: true, ...options });
  server.configStore.update(ONBOARDED);
  return server;
}

/**
 * A lane that serves the page must be serving the CURRENT bundle: the page's module tag has to name a built
 * /build/app-*.js and that file has to load, so a lane cannot pass against source modules or a missing build.
 * Run npm run build:client first (a build is not compared with the sources: concurrent test runs rewrite files).
 */
export async function assertBundleServed(httpUrl) {
  const built = join(root, 'dist', 'public', 'build');
  if (!existsSync(built)) throw new Error('dist/public/build is missing: run npm run build:client first');
  const html = await (await fetch(httpUrl)).text();
  const tag = /<script type="module" src="(\/build\/app-[\w-]+\.js)"><\/script>/.exec(html);
  if (!tag) throw new Error('the served page does not load a /build/app-*.js bundle');
  const script = await fetch(new URL(tag[1], httpUrl));
  if (!script.ok) throw new Error(`the page's bundle ${tag[1]} answered ${script.status}`);
}

// --- waiting (T-216) -----------------------------------------------------------------------------------------
/** Poll a condition until it returns something truthy; throws (with the label) on timeout, so a result is never ignored. */
export async function waitUntil(condition, { timeout = 5000, interval = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await condition();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeout} ms waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
/**
 * The page counts as connected once the status text reads "live" and the banner is hidden. The phone layout keeps
 * #conn-text in the off-canvas drawer, so it is only ever "attached", never "visible".
 */
export async function connected(page, timeout = 15000) {
  await page.locator('#conn-text').filter({ hasText: 'live' }).waitFor({ state: 'attached', timeout });
  await page.locator('.connection-status').waitFor({ state: 'hidden', timeout });
}

// --- lifecycle (T-220) ---------------------------------------------------------------------------------------
/**
 * Runs a lane. Everything registered with lane.own(closeFn) is closed in reverse order whether the body passes or
 * throws, a failure prints and sets the exit code, and the process then exits (a lingering PTY or socket must not
 * keep a passing lane alive).
 */
export async function runLane(body) {
  const cleanups = [];
  const lane = {
    own(close) { cleanups.push(close); return close; },
    tempDir(prefix) { const dir = mkdtempSync(join(tmpdir(), prefix)); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; },
    async server(dir, options) {
      const server = newServer(dir, options);
      cleanups.push(() => server.close());
      const listening = await server.listen();
      await assertBundleServed(listening.httpUrl);
      return { server, ...listening };
    },
    async browser(options) { const browser = await launchBrowser(options); cleanups.push(() => browser.close()); return browser; },
  };
  let failed = false;
  try { await body(lane); }
  catch (error) { failed = true; console.error(error); }
  finally {
    for (const close of cleanups.reverse()) { try { await close(); } catch (error) { failed = true; console.error('cleanup failed:', error); } }
  }
  process.exit(failed ? 1 : 0);
}
export { chromium, firefox, webkit };
