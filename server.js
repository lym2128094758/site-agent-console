import http from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { db, dataDir, digest, id, put, secret, seed, setting } from './store.js';
import { actions, approvalList, AppError, audit, buildAction, decide, endpoint, invoke } from './gateway.js';
import { chat } from './agent.js';

seed();
if (process.env.SITE_AGENT_MODEL_DEEPSEEK && setting('model', undefined) === undefined) {
  put('model', { name: 'deepseek-flash', url: 'https://api.deepseek.com/chat/completions', secretEnv: 'SITE_AGENT_MODEL_DEEPSEEK' });
}
const port = Number(process.env.PORT || 4870);
const admin = { name: 'admin', scope: null };
const tokenFile = join(dataDir, 'admin-token.txt');
if (!setting('adminDigest', null)) {
  const password = secret();
  writeFileSync(tokenFile, password + '\n', { mode: 0o600 });
  put('adminDigest', digest(password));
}
const sessions = new Map();
const maxAge = 8 * 3600;
const assets = new Map([
  ['/', ['text/html', './public/index.html']],
  ['/app.js', ['text/javascript', './public/app.js']],
  ['/style.css', ['text/css', './public/style.css']]
].map(([path, [contentType, file]]) => [path, [contentType, readFileSync(new URL(file, import.meta.url))]]));

const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Frame-Options': 'DENY'
};
function send(res, status, value, extra = {}) {
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8', ...extra });
  res.end(JSON.stringify(value));
}

async function body(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new AppError(415, '请求须使用 application/json。');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 48000) throw new AppError(413, '请求过大。');
    chunks.push(chunk);
  }
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new AppError(400, '请求须为有效的 JSON。'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AppError(400, '请求须为 JSON 对象。');
  return parsed;
}

const cookieId = req => req.headers.cookie?.match(/(?:^|;\s*)agent_session=([\w-]+)/)?.[1];
const cookie = (value, lifetime) => `agent_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${lifetime}`;
const gatewayToken = req => {
  const bearer = req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
  if (!bearer) throw new AppError(401, '请提供中转 API 令牌。');
  const token = db.prepare('SELECT id, scope FROM tokens WHERE digest = ?').get(digest(bearer));
  const scope = token ? JSON.parse(token.scope) : null;
  if (!scope || scope.siteRevision !== setting('site', null)?.revision) throw new AppError(401, '中转 API 令牌无效。');
  return { name: `token:${token.id}`, scope: scope.revisions };
};
const loginAttempts = [];
function login(input, req, res) {
  while (loginAttempts[0] < Date.now() - 60000) loginAttempts.shift();
  if (loginAttempts.length >= 10) throw new AppError(429, '尝试次数过多，请一分钟后重试。');
  const password = typeof input.password === 'string' ? input.password.trim() : '';
  if (!timingSafeEqual(Buffer.from(digest(password)), Buffer.from(setting('adminDigest', null)))) {
    loginAttempts.push(Date.now());
    throw new AppError(401, '管理员令牌不正确。');
  }
  for (const [key, expires] of sessions) if (expires <= Date.now()) sessions.delete(key);
  sessions.delete(cookieId(req));
  const session = secret();
  sessions.set(session, Date.now() + maxAge * 1000);
  send(res, 200, { ok: true }, { 'Set-Cookie': cookie(session, maxAge) });
}
function envName(value, prefix) {
  if (!value) return '';
  if (typeof value !== 'string' || !new RegExp(`^${prefix}[A-Z][A-Z0-9_]{0,60}$`).test(value)) {
    throw new AppError(400, `令牌变量名须以 ${prefix} 开头。`);
  }
  return value;
}
function state() {
  const site = setting('site', null);
  const model = setting('model', null);
  const definitions = actions();
  return { site, model, actions: definitions, approvals: approvalList(),
    tokens: db.prepare('SELECT id, name, scope FROM tokens ORDER BY rowid DESC').all().map(row => {
      const scope = JSON.parse(row.scope);
      const enabled = definitions.filter(action => action.enabled && scope.revisions.includes(action.revision));
      const active = scope.siteRevision === site?.revision && enabled.length > 0;
      return { id: row.id, name: row.name, scope: active ? enabled.map(action => action.id) : scope.ids, active };
    }),
    audit: db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 100').all()
  };
}
async function handle(req, res) {
  const host = req.headers.host;
  if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(host)) throw new AppError(403, '请通过本机地址访问。');
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new AppError(400, '请求路径无效。');
  const path = new URL(req.url, `http://${host}`).pathname;
  const method = req.method;
  const asset = assets.get(path);
  if (asset && method === 'GET') {
    res.writeHead(200, { ...headers, 'Content-Type': `${asset[0]}; charset=utf-8` });
    return res.end(asset[1]);
  }
  if (path === '/gateway/v1/invoke' && method === 'POST') {
    const input = await body(req);
    const actor = gatewayToken(req);
    const result = await invoke(input.action, input.params ?? {}, actor);
    return send(res, result.status === 'pending' ? 202 : 200, result);
  }
  if (path.startsWith('/gateway/v1/requests/') && method === 'GET') {
    const actor = gatewayToken(req);
    const row = db.prepare('SELECT status, created FROM approvals WHERE id = ? AND actor = ?')
      .get(path.slice('/gateway/v1/requests/'.length), actor.name);
    if (!row) throw new AppError(404, '找不到该请求。');
    const status = row.status === 'pending' && row.created < Date.now() - 15 * 60000 ? 'expired' : row.status;
    return send(res, 200, { status });
  }
  if (!path.startsWith('/api/')) throw new AppError(404, '页面不存在。');
  if (method !== 'GET' && (req.headers.origin !== `http://${host}` || req.headers['x-console-request'] !== '1')) {
    throw new AppError(403, '请求来源无效。');
  }
  if (path === '/api/login' && method === 'POST') return login(await body(req), req, res);
  if ((sessions.get(cookieId(req)) ?? 0) <= Date.now()) throw new AppError(401, '请登录管理后台。');
  if (path === '/api/logout' && method === 'POST') {
    sessions.delete(cookieId(req));
    return send(res, 200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
  }
  if (path === '/api/state' && method === 'GET') return send(res, 200, state());
  if (method !== 'POST') throw new AppError(404, '接口不存在。');
  const input = await body(req);
  switch (path) {
    case '/api/chat':
      return send(res, 200, await chat(input, admin));
    case '/api/approval':
      if (typeof input.id !== 'string' || typeof input.approve !== 'boolean') throw new AppError(400, '审批请求无效。');
      return send(res, 200, await decide(input.id, input.approve));
    case '/api/site': {
      const origin = endpoint(input.origin, 'site');
      const secretEnv = envName(input.secretEnv, 'SITE_AGENT_SITE_');
      const header = input.header || 'Authorization';
      if (!['Authorization', 'X-API-Key'].includes(header)) throw new AppError(400, '鉴权头类型无效。');
      const previous = setting('site', null);
      if (!previous || previous.origin !== origin || previous.secretEnv !== secretEnv || previous.header !== header) {
        put('site', { origin, secretEnv, header, revision: id() });
        audit('admin', 'site', 'configured');
      }
      break;
    }
    case '/api/model': {
      if (input.clear === true) put('model', null);
      else {
        const name = typeof input.name === 'string' ? input.name.trim() : '';
        if (!name || name.length > 150) throw new AppError(400, '请输入模型名称。');
        put('model', { name, url: endpoint(input.url, 'model'), secretEnv: envName(input.secretEnv, 'SITE_AGENT_MODEL_') });
      }
      audit('admin', 'model', 'configured');
      break;
    }
    case '/api/action': {
      const existing = actions().find(item => item.id === input.id);
      if (existing && input.revision !== existing.revision) throw new AppError(409, '操作已存在或已更新，请刷新后重试。');
      if (existing?.demo && typeof input.enabled !== 'boolean') throw new AppError(400, '请选择操作状态。');
      const definition = existing?.demo ? { ...existing, enabled: input.enabled, revision: id() } : buildAction(input, existing);
      db.prepare('INSERT INTO actions VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET definition = excluded.definition')
        .run(definition.id, JSON.stringify(definition));
      audit('admin', definition.id, 'configured');
      break;
    }
    case '/api/token': {
      const site = setting('site', null);
      const name = typeof input.name === 'string' ? input.name.trim().slice(0, 60) : '';
      if (!site || !name || !Array.isArray(input.scope) || input.scope.length === 0) {
        throw new AppError(400, '请先接入站点，并填写令牌名称和至少一个权限。');
      }
      const grants = actions().filter(action => !action.demo && action.enabled && input.scope.includes(action.id));
      if (grants.length !== input.scope.length) throw new AppError(400, '选定的操作权限已变更，请刷新后重试。');
      const token = secret();
      const tokenId = id();
      db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?)').run(tokenId, name, digest(token), JSON.stringify({
        siteRevision: site.revision, ids: grants.map(action => action.id), revisions: grants.map(action => action.revision)
      }));
      audit('admin', 'token', 'issued', tokenId);
      return send(res, 201, { token });
    }
    case '/api/token/revoke':
      if (typeof input.id !== 'string') throw new AppError(400, '令牌标识无效。');
      if (db.prepare('DELETE FROM tokens WHERE id = ?').run(input.id).changes) audit('admin', 'token', 'revoked', input.id);
      break;
    default:
      throw new AppError(404, '接口不存在。');
  }
  send(res, 200, { ok: true });
}

http.createServer((req, res) => {
  handle(req, res).catch(error => {
    if (!(error instanceof AppError)) console.error('Unexpected request failure:', error.name);
    if (!res.headersSent) send(res, error.status || 500, { error: error.status ? error.message : '服务器处理请求时出错。' });
  });
}).listen(port, '127.0.0.1', () => {
  console.log(`站点 Agent 控制台 http://127.0.0.1:${port}`);
  console.log(`管理员令牌文件 ${tokenFile}`);
});
