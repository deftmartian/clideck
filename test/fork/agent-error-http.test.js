const test = require('node:test');
const assert = require('node:assert/strict');
const { handleAgentErrorHttp } = require('../../src/agent-error-http');

test('a broken notice store is reported as storeError, not as a failing error field', async () => {
  const sent = [];
  const server = {
    allowLocalApi: () => true, allowLocalHost: () => true,
    persistence: { list: () => [{ id: 'a' }] }, sessions: new Map([['a', { id: 'a', closed: false }]]),
    agentErrors: { error: 'Cannot read errors.json.', list: () => [{ id: 'n1' }] },
    pluginRequests: { errorNotices: () => [] },
  };
  const req = { method: 'GET', url: '/api/session/errors?callerSessionId=a', headers: { host: '127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' } };
  const handled = await handleAgentErrorHttp(server, req, { setHeader() {} }, async () => ({}), (res, status, body) => sent.push([status, body]));
  assert.equal(handled, true, JSON.stringify(sent));
  assert.equal(sent[0][0], 200);
  assert.equal('error' in sent[0][1], false);
  assert.equal(sent[0][1].storeError, 'Cannot read errors.json.');
  assert.deepEqual(sent[0][1].notices, [{ id: 'n1' }]);
});
