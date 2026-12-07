# HTTP、MCP 与外部 Agent 接入

外部 Agent 可以用自己的模型，经 Baizhi 云浏览器工作台调度云浏览器。工作台的 `/mcp` 与 HTTP 接口共享任务、权限和作业回执。百智云原生 MCP 是供应商服务的独立入口。 [百智云原生 MCP 接入](https://capybrowser.app.baizhi.cloud/connect/mcp)

## 获取接入令牌

- 隔离的本地测试可以在服务端 `.env` 配置至少 24 个字符的 `EXTERNAL_ACCESS_TOKEN`。重载配置后，用同一令牌访问 HTTP 或工作台的 `/mcp`。
- 使用 `APP_EDITION=full` 时，管理员可在「外部接入」创建申请密钥。客户端以该密钥作为 Bearer 调用 `POST /api/agent/connect`，正文为 `{"name":"我的 Agent"}`。用返回的 `accessToken` 访问 `pollUrl`，获批后以该访问令牌调用工具。

客户端在请求中提供 `Authorization: Bearer <accessToken>`。HTTP 工具目录由 `GET /api/agent/catalog` 返回。MCP 客户端连接 `/mcp`，用 `tools/list` 获取工具和参数。服务器上的 `/agent-guide.md` 提供短版流程。

## 一次普通外部任务

HTTP 工具统一通过 `POST /api/agent/call` 调用，请求正文包含 `type` 和 `params`。

| 步骤 | MCP | HTTP 调用类型 |
| --- | --- | --- |
| 登记任务并保存 `task.id` | `task_begin` | `external.task.begin` |
| 启动原任务的云浏览器 | `task_start` | `external.task.start` |
| 操作已打开的页签 | 例如 `tabs_create`、`read_page` | `agent.tool`，传入工具 `name` 和 `args` |
| 查询原动作回执 | `job_status` | `external.job.get` |
| 查询任务、进度与历史 | `task_status`、`task_events`、`tasks_list` | `external.task.get`、`external.task.events`、`external.task.list` |
| 正常结束或取消 | `task_end`、`task_stop` | `external.task.end`、`external.task.stop` |

登记只创建任务记录。后续请求以 `externalTaskId` 指定原任务。有副作用的操作须指定稳定的 `requestId`，原动作重试沿用相同请求编号与参数。工具响应是 `pending` 时，用原 `jobId` 查询。MCP 最多同步等待 5 秒，HTTP 可设置 `timeoutMs`。 `browser.status=ready` 表示供应商会话已就绪，控制连接是否建立以 `task_start` 的完成回执为准。

页面写入结果不明时，工具保留原动作回执。核对页面后，可用 `task_verify_action` 或 `external.task.verify_action` 关联原写作业及之后成功的同轮次只读作业，确认 `applied` 或 `not_applied`。提交或发布的结果以业务回执为准。

会话结束前用 `task_downloads` 获取下载清单。MCP 的 `task_download` 可内嵌至多 1 MiB，较大的文件通过清单的 `downloadPath` 取回，HTTP 上限 16 MiB。文件只对原授权身份和任务轮次开放。

正常完成时可用 `task_end` 记录结果，取消用 `task_stop`。已启动的会话应继续核对到 `browser.status=released`。业务结果、资源释放和账单结算分别展示。续跑已收尾的任务时，先查询当前轮次，再调用 `task_resume` 或 `external.task.resume`，提供 `expectedAttempt` 和稳定的 `requestId`。存在待核对结果或网页写操作时，应先核对原结果并提供 `reviewedPreviousOutcome: true`。新轮次沿用任务 ID，为新动作生成各自的请求编号。

## 本地 stdio 桥接

已有 Streamable HTTP 支持的客户端可以直接连接 `/mcp`。只支持 stdio 的客户端，安装 Node.js 24 和项目依赖后，可配置 `scripts/stdio-mcp.mjs`。脚本路径使用本机的绝对路径，令牌使用工作台审批返回的访问令牌。

```json
{
  "mcpServers": {
    "baizhi-cloud-browser-workbench": {
      "command": "node",
      "args": ["/absolute/path/baizhi-cloud-browser-workbench/scripts/stdio-mcp.mjs"],
      "env": {
        "JARYN_MCP_URL": "https://workbench.example.com/mcp",
        "JARYN_MCP_ACCESS_TOKEN": "<accessToken>"
      }
    }
  }
}
```

默认请求期限为 75 秒，可用 `JARYN_MCP_TIMEOUT_MS` 调整。超时后先核对原动作和任务状态。部署验收及站点示例脚本也使用 `JARYN_MCP_URL` 和获批的 `JARYN_MCP_ACCESS_TOKEN`。

## 运维只读与模型委托

在 `APP_EDITION=full` 下，管理员可以单独审批「云浏览器运维只读」令牌。客户端使用获批令牌连接 `/mcp/admin`，可查询 `browser_capacity`、`browser_runtime` 和 `browser_runs`。第三方 Agent 要执行网页操作时需要单独的浏览器访问授权。

如需由工作台的模型执行任务，在「外部接入 → 外部模型委托」启用并选择模型连接。获批的助手可调用 `agent_run` 或 HTTP `agent.run`，提交 `title`、`goal` 和 `idempotencyKey`。任务沿用工作区预算和所选模型版本。

## 验收外部浏览器任务

将 `JARYN_MCP_URL` 指向工作台的 `/mcp`，并提供已获批的接入令牌。使用已配置百智云凭据的验收部署，并预留一次真实云会话的额度与费用。

```sh
npm run --silent deployment:browser-smoke
```

命令经 MCP 登记任务，用 HTTP 同键核对任务编号，在公开测试表单写入随机标识并独立读回，最后请求结束并确认原会话释放。输出记录原任务编号、作业回执与释放状态。同一 `--run-id <UUID>` 再次执行时只回查原任务。 [Selenium 公开输入页](https://www.selenium.dev/selenium/web/inputs.html) · [并发验收](capacity.md#云浏览器并发验收命令)

## 站点脚本示例

妙响示例脚本沿用同一组 MCP 地址和令牌。单曲输入 JSON 包含 `idempotencyKey`、`lyrics` 和 `style`。批次包含 `idempotencyKey` 和 `songs`，每个条目包含 `lyrics` 和 `style`。需要人工登录时，可在交互终端增加 `--login`。

```sh
node scripts/miaoxiang-song.mjs song.json
node scripts/miaoxiang-batch.mjs batch.json
```

脚本分别报告业务状态和浏览器释放状态。站点适配由本地夹具验证，真实站点登录、权限和作品回执以目标账号与站点当前状态为准。
