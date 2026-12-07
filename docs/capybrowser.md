# CapyBrowser 集成

CapyBrowser 提供实际运行网页的云端浏览器。Baizhi 云浏览器工作台负责归属、排队、执行回执与管理界面。应用后端通过百智云 OpenAPI 管理运行，Worker 通过 Playwright 连接对应浏览器的 CDP 控制端点。外部工具使用本项目的 HTTP 或 MCP 调用任务，查看和人工接管使用对应的授权入口。 [官方接入指南](https://capybrowser.app.baizhi.cloud/docs/installation.md)

## 运行与浏览器空间

- 一次临时任务使用独立运行，需要复用登录状态的任务可选择已授权的浏览器空间（Profile）。结束时检查供应商的保存结果，下次打开同一空间时核对站点登录状态。 [浏览器空间](https://capybrowser.app.baizhi.cloud/docs/reference-profiles.md)
- 会话创建使用持久化的幂等键和原参数。超时后查询原会话与原动作，按原回执恢复。工作台分别显示业务结果、浏览器释放、状态保存和账单结算。 [运行与恢复](https://capybrowser.app.baizhi.cloud/docs/reference-sessions.md) · [收尾与计费](https://capybrowser.app.baizhi.cloud/docs/reference-lifecycle.md)
- 工作台支持只读观看、人工接管和交还。交还后 Worker 读取原页面，再继续处理。需要等待登录、扫码或确认时，请给会话预留足够的运行时间。 [观看与人工处理](https://capybrowser.app.baizhi.cloud/docs/reference-human.md)
- 会话可选择平台线路或符合要求的自有代理。切换线路可能影响页面连接或正在传输的文件，切换后应核对实际连接和页面状态。 [网络出口](https://capybrowser.app.baizhi.cloud/docs/reference-egress.md)

## 凭据与文件

CapyBrowser Key 可通过服务端环境变量或工作台保存。使用页面保存时，后端通过官方接口验证凭据并加密存储，API 和 Worker 共用同一个 `BROWSER_SETTINGS_SECRET`。外部 Agent 使用项目签发的独立访问令牌。 [工作台配置](usage.md#运行配置) · [HTTP 与 MCP 接入](external-access.md)

上传使用工作区已授权的素材。下载应在原会话结束前取回，工作台核对大小和 SHA-256。外部接入需要请求同一任务轮次的下载清单，并用原令牌取回文件。 [百智云文件接口](https://capybrowser.app.baizhi.cloud/docs/reference-files.md)

## 接口和验证

官方接口能力和配额以账号实际可用的工具、线路和价格为准。先核对凭据与资源归属，再在已安排的测试预算内验收真实运行、页面读写、人工处理、保存和释放。 [接口对照](https://capybrowser.app.baizhi.cloud/docs/reference-access.md) · [OpenAPI 合同](https://capybrowser.app.baizhi.cloud/docs/browser-session-openapi.yaml) · [原生 MCP 工具 Schema](https://capybrowser.app.baizhi.cloud/docs/mcp-tools.json) · [容量验收](capacity.md)
