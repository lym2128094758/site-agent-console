import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('admin, Agent, approvals and scoped gateway work through HTTP', async t => {
  const hits = [];
  let modelInput;
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/model') {
      modelInput = input;
      res.end(JSON.stringify({ choices: [{ message: { tool_calls: [
        { type: 'function', function: { name: 'lookup', arguments: '{"accountId":"1001"}' } }
      ] } }] }));
      return;
    }
    hits.push({ path: req.url, method: req.method, input, key: req.headers['x-api-key'], request: req.headers['idempotency-key'] });
    res.end(JSON.stringify({ points: 120, internalNote: 'private-upstream-value' }));
  });
  const upstreamPort = await listen(upstream);
  t.after(() => upstream.close());
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  const data = await mkdtemp(join(tmpdir(), 'site-agent-test-'));
  const child = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(port), SITE_AGENT_DATA_DIR: data, SITE_AGENT_SITE_TEST: 'mock-site-key' },
    stdio: 'ignore'
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    await rm(data, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + port;
  const site = 'http://127.0.0.1:' + upstreamPort;
  let session;
  async function request(path, input, extra = {}) {
    const headers = input === undefined ? {} : {
      Origin: origin, 'X-Console-Request': '1', 'Content-Type': 'application/json'
    };
    if (session) headers.Cookie = session;
    const response = await fetch(origin + path, {
      method: input === undefined ? 'GET' : 'POST',
      headers: { ...headers, ...extra },
      body: input === undefined ? undefined : JSON.stringify(input)
    });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
  }

  for (let attempt = 0; attempt < 100; attempt++) {
    try { await request('/api/state'); break; } catch (error) {
      if (attempt === 99) throw error;
      await setTimeout(25);
    }
  }
  assert.equal((await request('/api/state')).status, 401);
  const password = (await readFile(join(data, 'admin-token.txt'), 'utf8')).trim();
  assert.equal((await request('/api/login', { password }, { Origin: 'https://invalid.test' })).status, 403);
  const login = await request('/api/login', { password });
  assert.equal(login.status, 200);
  session = login.cookie.split(';')[0];

  const demo = message => request('/api/chat', { mode: 'demo', message });
  assert.equal((await demo('查询账号 1001')).data.result.points, 120);
  const pending = (await demo('给账号 1001 加 50 积分')).data.approval.id;
  assert.equal((await demo('查询账号 1001')).data.result.points, 120);
  const approve = id => request('/api/approval', { id, approve: true });
  const approvals = await Promise.all([approve(pending), approve(pending)]);
  assert.deepEqual(approvals.map(item => item.status).sort(), [200, 409]);
  assert.equal((await demo('查询账号 1001')).data.result.points, 170);
  const discarded = (await demo('删除账号 1003')).data.approval.id;
  assert.equal((await request('/api/approval', { id: discarded, approve: false })).data.status, 'rejected');
  assert.equal((await demo('查询账号 1003')).status, 200);

  assert.equal((await request('/api/site', { origin: site, header: 'X-API-Key', secretEnv: 'SITE_AGENT_SITE_TEST' })).status, 200);
  const accountId = { name: 'accountId', type: 'string', required: true };
  const definition = (id, method, path, params) => ({ id, name: id, description: 'Manage test site', method, path, params, enabled: true });
  const lookup = definition('lookup', 'GET', '/admin/{accountId}', [accountId]);
  const rules = definition('rules', 'PATCH', '/admin/rules', [{ name: 'policy', type: 'object', required: true }]);
  for (const action of [lookup, rules]) assert.equal((await request('/api/action', action)).status, 200);
  assert.equal((await request('/api/model', { url: site + '/model', name: 'test' })).status, 200);
  const model = await request('/api/chat', { mode: 'site', message: 'Check points for account 1001' });
  assert.equal(model.data.result.points, 120);
  assert.match(JSON.stringify(modelInput), /Check points/);
  assert.doesNotMatch(JSON.stringify(modelInput), /private-upstream-value|mock-site-key/);
  assert.equal(hits[0].key, 'mock-site-key');
  assert.equal(hits[0].path, '/admin/1001');

  const readToken = (await request('/api/token', { name: 'read', scope: ['lookup'] })).data.token;
  const writeToken = (await request('/api/token', { name: 'write', scope: ['rules'] })).data.token;
  const invoke = (token, action, params) => request('/gateway/v1/invoke', { action, params }, { Authorization: 'Bearer ' + token });
  assert.equal((await invoke(readToken, 'rules', { policy: {} })).status, 403);
  assert.equal((await invoke(readToken, 'lookup', { accountId: '..' })).status, 400);
  assert.equal((await invoke(readToken, 'lookup', { accountId: '1001' })).status, 200);
  const modify = await invoke(writeToken, 'rules', { policy: { bonus: 2 } });
  assert.equal(modify.status, 202);
  assert.equal(hits.length, 2);
  const statusPath = '/gateway/v1/requests/' + modify.data.approval.id;
  assert.equal((await request(statusPath, undefined, { Authorization: 'Bearer ' + readToken })).status, 404);
  assert.equal((await approve(modify.data.approval.id)).status, 200);
  assert.equal((await request(statusPath, undefined, { Authorization: 'Bearer ' + writeToken })).data.status, 'succeeded');
  assert.deepEqual(hits[2].input, { policy: { bonus: 2 } });
  assert.equal(hits[2].request, modify.data.approval.id);
  const stale = await invoke(writeToken, 'rules', { policy: { bonus: 3 } });
  const state = (await request('/api/state')).data;
  assert.equal((await request('/api/action', { ...rules, revision: state.actions.find(item => item.id === 'rules').revision })).status, 200);
  assert.equal((await approve(stale.data.approval.id)).status, 409);
  assert.equal((await invoke(writeToken, 'rules', { policy: {} })).status, 403);
  assert.equal(hits.length, 3);
  const audit = (await request('/api/state')).data.audit;
  assert.ok(audit.some(event => event.action === 'rules' && event.outcome === 'succeeded'));
  assert.doesNotMatch(JSON.stringify(audit), /private-upstream-value|mock-site-key|bonus/);
});
