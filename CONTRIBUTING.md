# Working on CliDeck

Keep changes simple and focused. Open an issue before starting a large change.

Use Node.js 22.12 or newer. Run `npm ci`, then `npm run build:client` (the client
bundle, and Mermaid previews, exist only in a build), then `npm test`. Start the app with
`npm start -- --port 4200 --data-dir /tmp/clideck-dev` to keep development state
separate from your usual workspace. Run UI checks with
`npm run test:ui` (the fake-DOM suites share globals, so each runs in its own process),
and the browser lanes with `npm run test:browser:fork` and `npm run test:browser:mobile`
after `npm run build:client`. `npm test` is the hermetic entry point (it preloads
`test-support/hermetic.js`); plain `node --test` is not hermetic. The scripts under
`tools/smoke-*.js` need the relevant agent CLI and its account setup.

Include the problem, resulting behavior, and relevant checks in your pull request.
Test interface changes in both light and dark themes.
