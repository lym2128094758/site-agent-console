import { actions, AppError, invoke, jsonFetch } from './gateway.js';
import { setting } from './store.js';

const demoExamples = '可以输入「查询账号 1001」「给账号 1001 加 50 积分」或「删除账号 1003」。';
const demoRules = [
  [/^(?:请)?查询账号\s*([a-zA-Z0-9_-]+)[。！!]?$/, 'lookup_account'],
  [/^(?:请)?给账号\s*([a-zA-Z0-9_-]+)\s*加\s*(\d+)\s*积分[。！!]?$/, 'add_points'],
  [/^(?:请)?删除账号\s*([a-zA-Z0-9_-]+)[。！!]?$/, 'delete_account']
];

export async function chat(input, actor) {
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (!message || message.length > 4000) throw new AppError(400, '消息须为 1 至 4000 字符。');
  if (!['demo', 'site'].includes(input.mode)) throw new AppError(400, '请选择操作目标。');
  const demo = input.mode === 'demo';
  const available = actions().filter(action => action.enabled && action.demo === demo);
  if (!available.length) return { text: '当前目标没有已启用的操作。' };

  let selected;
  let args;
  const command = message.match(/^\/([a-z][a-zA-Z0-9_]{0,47})(?:\s+([\s\S]+))?$/);
  const model = setting('model', null);
  if (command) {
    selected = command[1];
    try { args = command[2] ? JSON.parse(command[2]) : {}; }
    catch { throw new AppError(400, '命令参数须为有效的 JSON 对象。'); }
  } else if (demo) {
    for (const [pattern, operation] of demoRules) {
      const match = message.match(pattern);
      if (!match) continue;
      selected = operation;
      args = { accountId: match[1] };
      if (match[2]) args.points = Number(match[2]);
      break;
    }
    if (!selected && !model) return { text: demoExamples };
  }
  if (!selected && model) {
    const key = model.secretEnv ? process.env[model.secretEnv] : null;
    if (model.secretEnv && !key) throw new AppError(409, '模型令牌环境变量尚未设置。');
    const tools = available.map(action => ({
      type: 'function',
      function: {
        name: action.id,
        description: `${action.name}。 ${action.description}`,
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: Object.fromEntries(action.params.map(({ name, type, label, min, max }) => [
            name, { type, description: label, minimum: min, maximum: max, ...(type === 'array' ? { items: {} } : {}) }
          ])),
          required: action.params.filter(param => param.required).map(param => param.name)
        }
      }
    }));
    const reply = await jsonFetch(model.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model: model.name,
        max_tokens: 500,
        ...(new URL(model.url).hostname === 'api.deepseek.com' ? { thinking: { type: 'disabled' } } : {}),
        messages: [
          { role: 'system', content: '你是站点管理操作选择器。每条指令最多调用一个已定义的操作。只有用户明确要求执行并已给齐必要参数时才调用。参数缺失时用中文提问。不得声称已执行任何操作。' },
          { role: 'user', content: message }
        ],
        tools
      })
    }, '模型');
    const modelMessage = reply?.choices?.[0]?.message;
    if (!modelMessage || (modelMessage.tool_calls && !Array.isArray(modelMessage.tool_calls))) {
      throw new AppError(502, '模型响应格式与配置的接口协议不兼容。');
    }
    const calls = modelMessage.tool_calls || [];
    if (calls.length > 1) return { text: '请将这条指令拆成单个操作后分别提交。' };
    if (!calls.length) return { text: typeof modelMessage.content === 'string' ? modelMessage.content.slice(0, 4000) : '请补充要执行的操作及其参数。' };
    selected = calls[0]?.function?.name;
    try { args = JSON.parse(calls[0]?.function?.arguments); }
    catch { throw new AppError(502, '模型返回的操作参数格式不正确。'); }
  } else if (!selected) {
    return { text: '请在站点接入中配置模型，或使用 /操作标识 {"参数":"值"} 运行已启用的操作。' };
  }

  const planned = available.find(action => action.id === selected);
  if (!planned) throw new AppError(403, '当前目标没有启用这个操作。');
  const output = await invoke(selected, args, actor, planned.revision);
  return { text: output.status === 'pending' ? '操作已提交，请核对目标和参数后确认。' : `${output.action}已完成。`, ...output };
}
