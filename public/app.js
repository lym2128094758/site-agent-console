const root = document.querySelector('#root');
const pages = [
  ['chat', '✦', 'Agent 对话'],
  ['site', '⌁', '站点接入'],
  ['actions', '≡', '操作管理'],
  ['approvals', '◷', '审批队列'],
  ['tokens', '◇', 'API 令牌'],
  ['audit', '▤', '操作审计']
];
const labels = {
  started: '执行中', succeeded: '成功', failed: '失败', denied: '拒绝访问',
  pending: '待审批', approved: '已批准', rejected: '已拒绝', invalid: '配置变更',
  configured: '已配置', issued: '已签发', revoked: '已撤销'
};
const examples = ['查询账号 1001', '给账号 1001 加 50 积分', '删除账号 1003'];
let state;
let view = 'chat';
let mode = 'demo';
let messages = [];
let editing;
let busy = false;
let draft = '';
let notice = '';
let failure = '';
let newToken = '';
let composing = false;

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
));
const json = value => esc(JSON.stringify(value, null, 2));
const time = value => new Date(value).toLocaleString('zh-CN', { hour12: false });
const badge = (value, neutral = false) => '<span class="tag' + (neutral ? ' neutral' : '') + '">' + esc(value) + '</span>';
const button = (label, action, value = '', css = 'base') => '<button type="button" class="' + css + '" data-click="' + action + '" data-value="' + esc(value) + '">' + esc(label) + '</button>';
const field = (label, name, value = '', attrs = '') => '<label>' + esc(label) + '<input name="' + name + '" value="' + esc(value) + '" ' + attrs + '></label>';
const statusBox = () => failure ? '<p class="notice error" role="alert">' + esc(failure) + '</p>' : notice ? '<p class="notice" role="status">' + esc(notice) + '</p>' : '';
const group = (title, desc, content) => '<section class="panel panel-pad"><div class="section-head"><h2>' + esc(title) + '</h2>' + (desc ? '<p class="muted">' + esc(desc) + '</p>' : '') + '</div>' + content + '</section>';
const form = (name, content) => '<form class="form" data-form="' + name + '">' + content + '</form>';
const modeActions = () => state.actions.filter(action => action.enabled && action.demo === (mode === 'demo'));

async function api(path, input) {
  const options = input === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Console-Request': '1' }, body: JSON.stringify(input)
  };
  const response = await fetch('/api/' + path, options);
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || '请求失败。'), { status: response.status });
  return data;
}

function login() {
  root.innerHTML = '<main class="login"><section class="panel"><span class="mark" aria-hidden="true">✦</span><h1>站点 Agent 控制台</h1>' +
    '<p class="muted">从服务启动时显示的 <code>admin-token.txt</code> 读取管理员令牌。</p>' +
    form('login', field('管理员令牌', 'password', '', 'type="password" required autocomplete="current-password"') +
      '<button class="primary">登录后台</button><div id="login-error" role="alert"></div>') + '</section></main>';
}

function render() {
  if (!state) return login();
  const current = pages.find(page => page[0] === view)[2];
  const info = {
    chat: '通过对话查询站点数据、发起操作。',
    site: '设置目标网站的管理 API 和 Agent 使用的模型。',
    actions: '为每个站点接口声明允许调用的方法、路径和参数。',
    approvals: '核对待执行操作的目标、方法和参数。',
    tokens: '为其他应用签发可以调用指定操作的中转令牌。',
    audit: '查看近期的配置、授权、审批和执行事件。'
  };
  const content = { chat: chatView, site: siteView, actions: actionsView, approvals: approvalsView, tokens: tokensView, audit: auditView };
  root.innerHTML = '<div class="shell"><aside class="side"><div class="brand"><span class="mark" aria-hidden="true">✦</span>' +
    '<div><strong>站点 Agent</strong><small>管理控制台</small></div></div><nav class="nav" aria-label="主导航">' +
    pages.map(([key, symbol, name]) => '<button data-click="nav" data-value="' + key + '"' + (key === view ? ' aria-current="page"' : '') +
      '><span class="nav-icon" aria-hidden="true">' + symbol + '</span>' + name +
      (key === 'approvals' && state.approvals.length ? '<span class="count">' + state.approvals.length + '</span>' : '') + '</button>').join('') +
    '</nav><div class="side-bottom">' + button('退出登录', 'logout', '', 'signout') +
    '</div></aside><div class="workspace"><header class="top"><strong>管理工作区</strong><span class="muted">' +
    '<span class="lamp" aria-hidden="true">● </span>本机运行 · 管理员</span>' + button('退出登录', 'logout', '', 'base mobile-exit') + '</header><main class="main">' +
    '<div class="title"><div><h1>' + current + '</h1><p class="muted">' + info[view] + '</p></div>' +
    (view === 'chat' ? button('清空对话', 'clear') : '') + '</div>' + statusBox() + content[view]() +
    '</main></div></div><dialog id="confirm" aria-labelledby="confirm-title"></dialog>';
}

function chatView() {
  const list = messages.filter(message => message.mode === mode);
  const welcome = '<div class="welcome"><span class="mark" aria-hidden="true">✦</span><h2>你想执行什么操作？</h2><p class="muted">' +
    (mode === 'demo' ? '使用内置测试账号体验查询、增加积分和删除。' : '描述目标和参数，或使用 /操作标识 后跟 JSON 参数。') +
    '</p><div class="suggestions">' + (mode === 'demo' ? examples.map(value => button(value, 'example', value)).join('') : '') + '</div></div>';
  const feed = list.map(message => {
    const pending = message.approval && state.approvals.find(row => row.id === message.approval.id);
    return '<div class="message ' + (message.user ? 'user' : '') + '"><div class="bubble">' +
      '<small>' + (message.user ? '你' : 'Agent') + '</small>' + esc(message.text) +
      (Object.hasOwn(message, 'result') ? '<pre>' + json(message.result) + '</pre>' : '') +
      (pending ? '<div class="actions-row">' + button('审核操作', 'review', pending.id, 'primary') + '</div>' : '') + '</div></div>';
  }).join('');
  const capabilities = modeActions().map(action => '<div class="row"><div><strong>' + esc(action.name) + '</strong><p class="muted">' +
    esc(action.id) + '</p></div>' + badge(action.method === 'GET' ? '读取' : '需审批', action.method === 'GET') + '</div>').join('');
  return '<div class="layout"><section class="panel chat"><div class="chat-head"><div class="agent-name"><span class="mark" aria-hidden="true">✦</span>' +
    '<div><h3>管理 Agent</h3><p class="muted">' + esc(state.model?.name || '本地指令') + '</p></div></div>' +
    '<select aria-label="操作目标" id="mode"><option value="demo"' + (mode === 'demo' ? ' selected' : '') + '>模拟站点</option>' +
    '<option value="site"' + (mode === 'site' ? ' selected' : '') + '>已接入站点</option></select></div>' +
    '<div class="feed" id="feed" role="log">' + (list.length ? feed : welcome) +
    (busy ? '<p class="muted" role="status">Agent 正在处理…</p>' : '') +
    '</div>' + button('跳到最新', 'jump', '', 'base jump') +
    '<form class="composer" data-form="chat"><textarea name="message" rows="2" maxlength="4000" aria-label="操作指令" placeholder="输入操作指令…">' +
    esc(draft) + '</textarea><button class="primary"' + (busy ? ' disabled' : '') + '>发送 ↑</button></form></section>' +
    '<aside class="rail">' + group('可用操作', '', capabilities || '<p class="muted">当前目标没有启用的操作。</p>') +
    group('执行目标', '', '<p>' + esc(mode === 'demo' ? '模拟站点' : state.site?.origin || '尚未接入站点') +
    '</p><p class="muted">写入操作需管理员确认。待审批请求会在 15 分钟后过期。</p>') + '</aside></div>';
}

function siteView() {
  const site = state.site || {};
  const model = state.model || {};
  return '<div class="form-grid">' + group('目标网站 API', '接入你拥有管理权限的站点。', form('site',
    field('站点地址', 'origin', site.origin, 'type="url" required placeholder="https://example.com"') +
    field('令牌环境变量', 'secretEnv', site.secretEnv, 'placeholder="SITE_AGENT_SITE_MY_SITE"') +
    '<fieldset><legend class="muted">鉴权请求头</legend><label><input type="radio" name="header" value="Authorization"' +
    (site.header !== 'X-API-Key' ? ' checked' : '') + '> Authorization Bearer</label><label><input type="radio" name="header" value="X-API-Key"' +
    (site.header === 'X-API-Key' ? ' checked' : '') + '> X-API-Key</label></fieldset>' +
    '<p class="muted">在服务端 .env 设置令牌变量。修改站点接入配置后，旧令牌和待审批的站点请求将失效。</p><div><button class="primary">保存站点</button></div>')) +
    group('模型连接', '支持 Chat Completions 工具调用。模型接收对话指令和操作定义。', form('model',
      field('请求地址', 'url', model.url, 'type="url" required placeholder="https://api.deepseek.com/chat/completions"') +
      field('模型名称', 'name', model.name, 'required placeholder="deepseek-flash"') +
      field('令牌环境变量', 'secretEnv', model.secretEnv, 'placeholder="SITE_AGENT_MODEL_DEEPSEEK"') +
      '<div class="actions-row"><button class="primary">保存模型</button>' + (state.model ? button('停用模型', 'model-off') : '') + '</div>')) + '</div>';
}

function actionsView() {
  const existing = state.actions.find(action => action.id === editing);
  const list = state.actions.map(action => '<div class="row"><div><strong>' + esc(action.name) + '</strong> ' +
    badge(action.enabled ? '启用' : '停用', !action.enabled) + (action.demo ? ' ' + badge('模拟', true) : '') +
    '<p><code>' + esc(action.method + ' ' + action.path) + '</code></p><p class="muted">' + esc(action.description) + '</p></div>' +
    (action.demo ? button(action.enabled ? '停用' : '启用', 'toggle-demo', action.id) : button('编辑', 'edit', action.id)) + '</div>').join('');
  const editor = editing === undefined ? '' : group(existing ? '编辑操作' : '新增操作',
    '路径参数写在花括号中。其余 GET 参数映射为查询字符串，写入参数映射为 JSON。', form('action',
    field('操作标识', 'id', existing?.id, 'required pattern="[a-z][a-zA-Z0-9_]{0,47}"' + (existing ? ' readonly' : '')) +
    field('操作名称', 'name', existing?.name, 'required maxlength="50"') +
    field('操作说明', 'description', existing?.description, 'required maxlength="200"') +
    '<label>HTTP 方法<select name="method">' + ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map(method =>
      '<option' + (existing?.method === method ? ' selected' : '') + '>' + method + '</option>').join('') + '</select></label>' +
    field('路径', 'path', existing?.path, 'required placeholder="/accounts/{accountId}"') +
    '<label>参数定义 JSON<textarea name="params" rows="8" required>' +
    json(existing?.params || [{ name: 'accountId', type: 'string', label: '账号 ID', required: true }]) + '</textarea></label>' +
    '<p class="muted">支持 string、integer、boolean。写入还支持 object 和 array，整数可设 min / max。保存修改后，已有令牌对此操作的授权需要重新签发。</p>' +
    '<label class="check"><input type="checkbox" name="enabled"' + (existing?.enabled !== false ? ' checked' : '') + '>启用操作</label>' +
    '<div class="actions-row"><button class="primary">保存操作</button>' + button('取消', 'cancel-edit') + '</div>'));
  return '<div class="form-grid">' + group('已定义的操作', '', button('新增操作', 'edit', '', 'primary') + list) + editor + '</div>';
}

function approvalsView() {
  const list = state.approvals.map(row => '<div class="row"><div><strong>' + esc(row.action) + '</strong><p class="muted">' +
    esc(row.target + ' · ' + time(row.created)) + '</p><code>' + esc(row.method + ' ' + row.path) + '</code></div>' +
    button('审核操作', 'review', row.id, 'primary') + '</div>').join('');
  return group('待审批请求', '', list || '<p class="muted">当前没有待审批请求。</p>');
}

function tokensView() {
  const choices = state.actions.filter(action => action.enabled && !action.demo);
  const list = state.tokens.map(token => '<div class="row"><div><strong>' + esc(token.name) + '</strong> ' +
    badge(token.active ? '有效' : '已失效', !token.active) + '<p class="muted">' + esc(token.scope.join('、')) +
    '</p></div>' + button('撤销', 'revoke', token.id) + '</div>').join('');
  return '<div class="form-grid">' + group('签发中转令牌', '', choices.length && state.site ? form('token',
    field('令牌名称', 'name', '', 'required maxlength="60"') +
    '<fieldset><legend class="muted">允许调用的操作</legend>' + choices.map(action =>
      '<label><input type="checkbox" name="scope" value="' + esc(action.id) + '">' + esc(action.name) +
      ' · ' + esc(action.method) + '</label>').join('') + '</fieldset><div><button class="primary">签发令牌</button></div>') :
    '<p class="muted">请先配置目标站点并启用至少一个真实站点操作。</p>') +
    group('已签发的令牌', '调用入口 POST /gateway/v1/invoke', (newToken ? '<p class="notice">请复制令牌，它只显示这一次。</p>' +
      '<pre>' + esc(newToken) + '</pre><div class="actions-row">' + button('复制令牌', 'copy-token') + '</div>' : '') +
    (list || '<p class="muted">暂无令牌。</p>')) + '</div>';
}

function auditView() {
  const rows = state.audit.map(row => '<tr><td>' + esc(time(row.time)) + '</td><td>' + esc(row.actor) +
    '</td><td><code>' + esc(row.action) + '</code></td><td>' + badge(labels[row.outcome] || row.outcome, true) +
    '</td><td><code>' + esc(row.request || '—') + '</code></td></tr>').join('');
  return group('最近 100 条事件', '', '<div class="actions-row">' + button('刷新', 'refresh') + '</div>' +
    (rows ? '<div class="table-wrap"><table><thead><tr><th>时间</th><th>调用方</th><th>操作</th><th>结果</th><th>请求 ID</th></tr></thead><tbody>' +
      rows + '</tbody></table></div>' : '<p class="muted">暂无审计记录。</p>'));
}

function updateFeed(jump = true) {
  const feed = document.querySelector('#feed');
  const jumpButton = document.querySelector('.jump');
  if (!feed || !jumpButton) return;
  if (jump) feed.scrollTop = feed.scrollHeight;
  jumpButton.hidden = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 24;
}

function review(request) {
  const row = state.approvals.find(entry => entry.id === request);
  if (!row) return;
  const dialog = document.querySelector('#confirm');
  dialog.innerHTML = '<h2 id="confirm-title">确认' + esc(row.action) + '</h2><p class="muted">' +
    esc(row.target) + '</p><p><code>' + esc(row.method + ' ' + row.path) + '</code></p><pre>' + json(row.params) +
    '</pre><div id="approval-error" role="alert"></div><div class="actions-row">' +
    button('返回', 'close-review') + button('拒绝请求', 'reject', row.id) +
    button('确认执行', 'approve', row.id, row.method === 'DELETE' ? 'danger' : 'primary') + '</div>';
  dialog.addEventListener('cancel', event => event.preventDefault(), { once: false });
  dialog.showModal();
  dialog.querySelector('button').focus();
}

async function refresh() { state = await api('state'); }
function show() { render(); updateFeed(); }

async function handleForm(event) {
  const kind = event.target.dataset.form;
  if (!kind) return;
  event.preventDefault();
  if (kind === 'chat' && (busy || composing)) return;
  const submit = event.submitter || event.target.querySelector('button');
  const formData = new FormData(event.target);
  const input = Object.fromEntries(formData);
  const clicked = message => { failure = ''; notice = message; show(); };
  if (kind === 'login') {
    submit.disabled = true;
    try { await api('login', input); await refresh(); show(); }
    catch (error) {
      const alert = document.querySelector('#login-error');
      if (alert) { alert.textContent = error.message; alert.className = 'notice error'; }
    } finally { submit.disabled = false; }
    return;
  }
  if (kind === 'chat') {
    const message = input.message.trim();
    if (!message) return;
    const sentMode = mode;
    const originalFeed = document.querySelector('#feed');
    const nearEnd = !originalFeed || originalFeed.scrollHeight - originalFeed.scrollTop - originalFeed.clientHeight < 32;
    messages.push({ user: true, text: message, mode: sentMode });
    busy = true;
    draft = '';
    notice = '';
    failure = '';
    show();
    try {
      const reply = await api('chat', { message, mode: sentMode });
      messages.push({ ...reply, mode: sentMode });
      await refresh();
    } catch (error) {
      if (error.status === 401) { state = undefined; messages = []; }
      else messages.push({ text: error.message, mode: sentMode });
    } finally {
      busy = false;
      const feed = document.querySelector('#feed');
      const follow = feed ? feed.scrollHeight - feed.scrollTop - feed.clientHeight < 32 : nearEnd;
      const oldTop = feed?.scrollTop || 0;
      render();
      const next = document.querySelector('#feed');
      if (next && !follow) next.scrollTop = oldTop;
      updateFeed(follow);
      if (view === 'chat') document.querySelector('textarea[name="message"]')?.focus();
    }
    return;
  }
  submit.disabled = true;
  event.target.querySelector('.form-error')?.remove();
  try {
    if (kind === 'action') {
      try { input.params = JSON.parse(input.params); }
      catch { throw new Error('参数定义须为有效的 JSON 数组。'); }
      input.enabled = formData.has('enabled');
      input.revision = state.actions.find(action => action.id === editing)?.revision;
      await api(kind, input);
      editing = undefined;
    } else if (kind === 'token') {
      input.scope = formData.getAll('scope');
      newToken = (await api(kind, input)).token;
    } else {
      await api(kind, input);
    }
    await refresh();
    clicked(kind === 'token' ? '令牌已签发。' : '配置已保存。');
  } catch (error) {
    const alert = document.createElement('p');
    alert.className = 'notice error form-error';
    alert.setAttribute('role', 'alert');
    alert.textContent = error.message;
    event.target.append(alert);
  } finally { submit.disabled = false; }
}

document.addEventListener('submit', handleForm);
document.addEventListener('input', event => {
  if (event.target.matches('textarea[name="message"]')) draft = event.target.value;
});
document.addEventListener('change', event => {
  if (event.target.id === 'mode') { mode = event.target.value; draft = ''; show(); }
});
document.addEventListener('scroll', event => { if (event.target.id === 'feed') updateFeed(false); }, true);
document.addEventListener('compositionstart', () => { composing = true; });
document.addEventListener('compositionend', () => { composing = false; });
document.addEventListener('keydown', event => {
  if (event.target.matches('textarea[name="message"]') && event.key === 'Enter' && !event.shiftKey &&
      !event.isComposing && !composing && event.keyCode !== 229) {
    event.preventDefault();
    event.target.form.requestSubmit();
  }
});
document.addEventListener('click', async event => {
  const target = event.target.closest('button[data-click]');
  if (!target || target.disabled) return;
  const { click, value } = target.dataset;
  if (click === 'example') {
    draft = value;
    const input = document.querySelector('textarea[name="message"]');
    input.value = value;
    input.focus();
    return;
  }
  if (click === 'jump') return updateFeed();
  if (click === 'review') return review(value);
  if (click === 'close-review') return target.closest('dialog').close();
  if (click === 'nav') {
    view = value;
    notice = '';
    failure = '';
    newToken = '';
    show();
    if (['approvals', 'audit'].includes(view)) {
      try { await refresh(); if (view === value && !document.querySelector('dialog[open]')) show(); }
      catch (error) { failure = error.message; show(); }
    }
    return;
  }
  target.disabled = true;
  notice = '';
  failure = '';
  try {
    if (click === 'clear') {
      messages = messages.filter(message => message.mode !== mode);
    } else if (click === 'edit') {
      editing = value;
    } else if (click === 'cancel-edit') {
      editing = undefined;
    } else if (click === 'model-off') {
      await api('model', { clear: true });
      await refresh();
    } else if (click === 'toggle-demo') {
      const action = state.actions.find(item => item.id === value);
      await api('action', { id: value, enabled: !action.enabled, revision: action.revision });
      await refresh();
    } else if (click === 'approve' || click === 'reject') {
      const dialog = target.closest('dialog');
      const controls = [...dialog.querySelectorAll('button')];
      controls.forEach(control => { control.disabled = true; });
      try {
        const output = await api('approval', { id: value, approve: click === 'approve' });
        const related = messages.find(message => message.approval?.id === value);
        if (related) {
          related.text = output.status === 'succeeded' ? output.action + '已完成。' : '操作已拒绝。';
          if (Object.hasOwn(output, 'result')) related.result = output.result;
          delete related.approval;
        }
        notice = output.status === 'succeeded' ? output.action + '已完成。' : '操作请求已拒绝。';
        await refresh();
      } catch (error) {
        dialog.querySelector('#approval-error').textContent = error.message;
        dialog.querySelector('#approval-error').className = 'notice error';
        controls[0].disabled = false;
        await refresh().catch(() => {});
        return;
      }
    } else if (click === 'refresh') {
      await refresh();
    } else if (click === 'revoke') {
      await api('token/revoke', { id: value });
      newToken = '';
      await refresh();
      notice = '令牌已撤销。';
    } else if (click === 'copy-token') {
      await navigator.clipboard.writeText(newToken);
      notice = '令牌已复制。';
    } else if (click === 'logout') {
      await api('logout', {});
      state = undefined;
      messages = [];
      draft = '';
      newToken = '';
      editing = undefined;
      view = 'chat';
      mode = 'demo';
    }
    show();
  } catch (error) {
    if (error.status === 401) state = undefined;
    failure = error.message;
    show();
  } finally { target.disabled = false; }
});

try { await refresh(); show(); }
catch (error) {
  login();
  if (error.status !== 401) {
    const alert = document.querySelector('#login-error');
    alert.textContent = error.message;
    alert.className = 'notice error';
  }
}
