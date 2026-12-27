# 站点 Agent 控制台

通过对话管理你有权操作的网站。内置模拟站点、自定义 HTTP 操作、中转 API、写入审批和操作审计。运行需要 Node.js 24 或更新版本。

## 启动

```powershell
npm start
```

打开 [控制台](http://127.0.0.1:4870)，用启动时显示的 `data/admin-token.txt` 中的令牌登录。服务只监听本机，数据库保存在 `data/console.sqlite`。模拟账号包括 1001、1002、1003，可在 Agent 对话中输入「查询账号 1001」「给账号 1001 加 50 积分」「删除账号 1003」。

## 配置站点和模型

1. 在「站点接入」填写网站管理 API 的源地址。支持 HTTPS 及本机 HTTP。若站点需要鉴权，在项目的 `.env` 设置 `SITE_AGENT_SITE_MY_SITE`，重启服务，并在界面填写变量名和鉴权头。
2. 在「操作管理」创建已经由目标站点实现的接口，例如 `GET /admin/accounts/{accountId}` 或 `PATCH /admin/policies/{policyId}`。路径参数使用必填字符串或整数。其余 GET 参数走查询字符串，写入参数走 JSON 请求体。
3. 在「Agent 对话」选择「已接入站点」。配置模型后可输入自然语言。也可使用 `/操作标识 {"accountId":"1001"}` 直接调用。
4. 使用 DeepSeek 时，在 `.env` 添加 `SITE_AGENT_MODEL_DEEPSEEK=你的密钥` 并重启服务。新安装将自动配置 `deepseek-flash`。已有配置可在「站点接入」手动设置请求地址 `https://api.deepseek.com/chat/completions`、模型名和变量名。
5. 每条消息选择一项操作。模型仅接收当前指令和已启用的操作定义。网站响应直接显示在后台。组织复杂事务时，可将目标站点提供的批处理或规则更新接口注册为一项操作。站点决定接口可访问的数据和可修改的机制。

启用的 GET 操作会直接执行，因此只应将无副作用的接口注册为 GET。所有写入进入审批队列，管理员核对请求参数后执行。审批 15 分钟内有效，站点配置或操作定义变更后相应待审批请求失效。超时或目标站点异常时，请先核对站点实际状态。网关为上游请求提供 `Idempotency-Key`，实际去重由上游实现。

## 中转 API

在「API 令牌」中按操作签发权限。请求和响应示例中的账号、操作标识须替换为实际定义。以下为 PowerShell 示例。

```powershell
$headers = @{ Authorization = "Bearer $env:MY_GATEWAY_TOKEN" }
$body = @{ action = 'lookup_account_live'; params = @{ accountId = '1001' } } | ConvertTo-Json -Depth 5
Invoke-RestMethod http://127.0.0.1:4870/gateway/v1/invoke -Method Post -Headers $headers -ContentType 'application/json' -Body $body
```

读取成功返回 200 和结果。写入返回 202 和 `approval.id`，必须在后台审批，可凭原令牌请求 `GET /gateway/v1/requests/{id}` 查询状态。「操作审计」展示执行和授权事件，包含时间、调用方和请求标识。密钥、参数和上游返回数据不会写入审计记录。待审批记录为核对和执行保存参数。

## 测试

```powershell
npm test
```

测试使用临时数据库和模拟管理 API，覆盖登录、Agent 工具选择、读写、并发审批、令牌权限及权限变更。当前版本面向单管理员本机使用。
