import { db, id, setting } from './store.js';

export class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const actions = () => db.prepare('SELECT definition FROM actions ORDER BY rowid').all()
  .map(row => JSON.parse(row.definition));

export const audit = (actor, action, outcome, request = null) => db.prepare(
  'INSERT INTO audit(time, actor, action, outcome, request) VALUES (?, ?, ?, ?, ?)'
).run(Date.now(), actor, action, outcome, request);

export function endpoint(raw, kind) {
  let url;
  try { url = new URL(raw); } catch { throw new AppError(400, '请输入有效的 API 地址。'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) ||
      url.username || url.password || url.hash || url.search || (kind === 'site' && url.pathname !== '/')) {
    throw new AppError(400, 'API 地址须使用 HTTPS，本机可用 HTTP。站点地址请只填写协议、主机及端口。');
  }
  return kind === 'site' ? url.origin : url.href;
}

const identifier = /^[a-z][a-zA-Z0-9_]{0,47}$/;
const parameterSlot = /\{([a-z][a-zA-Z0-9_]{0,47})\}/g;
const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

function plainText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function buildAction(input, existing) {
  const name = plainText(input.name, 50);
  const description = plainText(input.description, 200);
  const path = plainText(input.path, 250);
  if (!identifier.test(input.id || '') || !name || !description || !methods.includes(input.method) ||
      !/^\/(?:[a-zA-Z0-9_~.-]+|\{[a-z][a-zA-Z0-9_]{0,47}\})(?:\/(?:[a-zA-Z0-9_~.-]+|\{[a-z][a-zA-Z0-9_]{0,47}\}))*$/.test(path) ||
      path.split('/').some(part => part === '.' || part === '..')) {
    throw new AppError(400, '请检查操作标识、名称、说明和路径。路径参数须独占一段。');
  }
  if (!Array.isArray(input.params) || input.params.length > 20) throw new AppError(400, '最多可定义 20 个参数。');
  const seen = new Set();
  const params = input.params.map(param => {
    if (!param || !identifier.test(param.name || '') || seen.has(param.name) ||
        !['string', 'integer', 'boolean', 'object', 'array'].includes(param.type) ||
        (input.method === 'GET' && ['object', 'array'].includes(param.type))) {
      throw new AppError(400, '参数名无效、重复或类型不受支持。');
    }
    seen.add(param.name);
    const parsed = { name: param.name, type: param.type, label: plainText(param.label, 60) || param.name, required: param.required === true };
    for (const bound of ['min', 'max']) {
      if (param[bound] === undefined) continue;
      if (parsed.type !== 'integer' || !Number.isSafeInteger(param[bound])) throw new AppError(400, '数值范围须为整数。');
      parsed[bound] = param[bound];
    }
    if (parsed.min > parsed.max) throw new AppError(400, '参数下限不能超过上限。');
    return parsed;
  });
  for (const [, name] of path.matchAll(parameterSlot)) {
    if (!params.find(param => param.name === name && param.required && ['string', 'integer'].includes(param.type))) {
      throw new AppError(400, '路径参数必须定义为必填的字符串或整数。');
    }
  }
  return { id: input.id, name, description, path, method: input.method, params, enabled: input.enabled === true, demo: existing?.demo === true, revision: id() };
}

function validate(action, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AppError(400, '参数须为 JSON 对象。');
  const parameters = Object.create(null);
  if (Object.keys(input).some(key => !action.params.some(param => param.name === key))) {
    throw new AppError(400, '请求含有未定义的参数。');
  }
  for (const param of action.params) {
    if (!Object.hasOwn(input, param.name)) {
      if (param.required) throw new AppError(400, `请提供${param.label}。`);
      continue;
    }
    const value = input[param.name];
    const valid = param.type === 'integer'
      ? Number.isSafeInteger(value) && value >= (param.min ?? Number.MIN_SAFE_INTEGER) && value <= (param.max ?? Number.MAX_SAFE_INTEGER)
      : param.type === 'boolean' ? typeof value === 'boolean'
      : param.type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
      : param.type === 'array' ? Array.isArray(value)
      : typeof value === 'string' && value.trim().length > 0 && value.length <= 500;
    if (!valid) throw new AppError(400, `${param.label}不符合参数约束。`);
    parameters[param.name] = value;
  }
  for (const [, key] of action.path.matchAll(parameterSlot)) {
    if (!/^[a-zA-Z0-9_~-][a-zA-Z0-9_.~-]{0,127}$/.test(String(parameters[key]))) {
      throw new AppError(400, `路径参数 ${key} 含有不支持的字符。`);
    }
  }
  return parameters;
}

export async function jsonFetch(url, init, label, limit = 65536) {
  let response;
  try {
    response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(12000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new AppError(502, `${label}返回 HTTP ${response.status}。`);
    }
    if (!response.body) return null;
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        throw new AppError(502, `${label}响应过大，请在上游接口限定返回字段或分页。`);
      }
      chunks.push(value);
    }
    const body = Buffer.concat(chunks).toString('utf8');
    return body ? JSON.parse(body) : null;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(502, `${label}请求失败，或响应不是有效的 JSON。`);
  }
}

function demo(action, params) {
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(params.accountId);
  if (!account) throw new AppError(404, '模拟站点找不到该账号。');
  if (action.id === 'lookup_account') return account;
  if (action.id === 'add_points') {
    return db.prepare('UPDATE accounts SET points = points + ? WHERE id = ? RETURNING id, points')
      .get(params.points, params.accountId);
  }
  db.prepare('DELETE FROM accounts WHERE id = ?').run(params.accountId);
  return { id: params.accountId, deleted: true };
}

async function execute(action, params, actor, request) {
  audit(actor, action.id, 'started', request);
  try {
    let result;
    if (action.demo) result = demo(action, params);
    else {
      const site = setting('site', null);
      if (!site) throw new AppError(409, '请先在站点接入中保存目标 API。');
      const pathKeys = new Set([...action.path.matchAll(parameterSlot)].map(match => match[1]));
      const path = action.path.replace(parameterSlot, (_, key) => encodeURIComponent(params[key]));
      const url = new URL(path, site.origin);
      const remaining = Object.entries(params).filter(([key]) => !pathKeys.has(key));
      const headers = { Accept: 'application/json', 'Idempotency-Key': request };
      if (site.secretEnv) {
        const token = process.env[site.secretEnv];
        if (!token) throw new AppError(409, '站点令牌环境变量尚未设置。');
        headers[site.header] = site.header === 'Authorization' ? `Bearer ${token}` : token;
      }
      const init = { method: action.method, headers };
      if (action.method === 'GET' || (action.method === 'DELETE' && !remaining.length)) {
        for (const [key, value] of remaining) url.searchParams.set(key, value);
      } else {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(Object.fromEntries(remaining));
      }
      result = await jsonFetch(url, init, '目标站点');
    }
    audit(actor, action.id, 'succeeded', request);
    return { status: 'succeeded', action: action.name, result };
  } catch (error) {
    audit(actor, action.id, 'failed', request);
    throw error;
  }
}

export async function invoke(actionId, input, actor, expectedRevision) {
  const action = actions().find(item => item.id === actionId && item.enabled && (!expectedRevision || item.revision === expectedRevision) &&
    (actor.scope === null || (!item.demo && actor.scope.includes(item.revision))));
  if (!action) {
    audit(actor.name, typeof actionId === 'string' && identifier.test(actionId) ? actionId : 'invoke', 'denied');
    throw new AppError(403, '该操作未启用或当前调用方无权限。');
  }
  const params = validate(action, input);
  if (!action.demo && !setting('site', null)) throw new AppError(409, '请先保存目标站点 API。');
  const request = id();
  if (action.method === 'GET') return execute(action, params, actor.name, request);
  const target = action.demo ? '模拟站点' : setting('site', null).origin;
  const approval = { id: request, action: action.name, method: action.method, target, path: action.path, params };
  const payload = { ...approval, revision: action.revision, siteRevision: action.demo ? null : setting('site', null).revision };
  db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?)')
    .run(request, actor.name, action.id, JSON.stringify(payload), 'pending', Date.now());
  audit(actor.name, action.id, 'pending', request);
  return { status: 'pending', action: action.name, approval };
}

export const approvalList = () => db.prepare(
  "SELECT id, actor, payload, created FROM approvals WHERE status = 'pending' AND created >= ? ORDER BY created DESC LIMIT 100"
).all(Date.now() - 15 * 60000).map(row => {
  const { action, method, target, path, params } = JSON.parse(row.payload);
  return { id: row.id, actor: row.actor, created: row.created, action, method, target, path, params };
});

export async function decide(request, approve) {
  const row = db.prepare("SELECT * FROM approvals WHERE id = ? AND status = 'pending'").get(request);
  if (!row || row.created < Date.now() - 15 * 60000) throw new AppError(409, '审批已处理或已过期。');
  if (!approve) {
    db.prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(request);
    audit('admin', row.operation, 'rejected', request);
    return { status: 'rejected', action: row.operation };
  }
  const payload = JSON.parse(row.payload);
  const action = actions().find(item => item.id === row.operation && item.enabled && item.revision === payload.revision);
  const tokenId = row.actor.startsWith('token:') ? row.actor.slice(6) : null;
  const token = tokenId ? db.prepare('SELECT scope FROM tokens WHERE id = ?').get(tokenId) : null;
  if (!action || (!action.demo && payload.siteRevision !== setting('site', null)?.revision) ||
      (tokenId && (!token || !JSON.parse(token.scope).revisions.includes(action.revision)))) {
    db.prepare("UPDATE approvals SET status = 'invalid' WHERE id = ?").run(request);
    audit('admin', row.operation, 'invalid', request);
    throw new AppError(409, '目标配置或调用权限已变更，请重新提交。');
  }
  db.prepare("UPDATE approvals SET status = 'running' WHERE id = ?").run(request);
  audit('admin', row.operation, 'approved', request);
  try {
    const result = await execute(action, payload.params, row.actor, request);
    db.prepare("UPDATE approvals SET status = 'succeeded' WHERE id = ?").run(request);
    return result;
  } catch (error) {
    db.prepare("UPDATE approvals SET status = 'failed' WHERE id = ?").run(request);
    throw error;
  }
}
