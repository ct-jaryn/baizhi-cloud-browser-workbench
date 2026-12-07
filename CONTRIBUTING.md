# 贡献指南

欢迎提交可复现的问题、文档改进、测试用例和代码。涉及凭据或权限的问题请通过[安全报告渠道](SECURITY.md)反馈。

## 开发与验证

按 [README](README.md#本地开发) 启动工作台。后端改动应验证 Node.js 24 和 PostgreSQL 18，前端改动可通过 Vite 调试。测试使用专用数据库，避免连接自己的工作台数据库。

```sh
npm ci
npm run typecheck:server
npm run typecheck:web
npm run build:web
npm test -- --test-concurrency=2
```

设置 `JARYN_TEST_DATABASE_URL` 启用 PostgreSQL 集成测试，设置 `JARYN_BROWSER_TEST_EXECUTABLE` 启用需要本机 Chromium 的用例。CI 使用隔离的 PostgreSQL 和 Chromium，无需百智云或模型凭据。只运行一个测试文件时，可用 `npm test -- 路径/文件.test.ts`。

## 提交改动

1. 描述问题、预期结果、复现步骤和验证环境。提供已脱敏的错误、日志或截图。
2. 让改动集中在同一个问题。修改配置、接口或迁移时，同步更新相关文档，并验证现有部署的兼容性。
3. 在 Pull Request 中列出运行过的检查，以及需要外部凭据、专用账号或真实云会话才能完成的验证。

在获准访问的测试页面和测试账号上验证站点适配。从其他项目迁入代码、夹具或规则时，保留许可证及署名，并在对应目录的 `SOURCE.md` 中注明来源。 [项目许可证](LICENSE)
