# Baizhi 云浏览器工作台

**用一个可自托管的开源工作台，把网页任务交给百智云云浏览器。**

你可以直接打开一个云端浏览器，或者把网页任务交给 Agent。网页在长亭百智云 CapyBrowser 中运行，你可以在工作台查看进度，在需要登录或确认时接手。经供应商确认保存的浏览器空间可在后续任务中复用。

[了解百智云云浏览器](https://www.baizhi.cloud/landing/capybrowser) · [云浏览器控制台](https://capybrowser.app.baizhi.cloud/overview) · [探索长亭百智云产品](https://baizhi.cloud/)

## 可以做什么

- **手动操作云浏览器**。从工作台打开网页、观看画面、输入并结束会话。可选浏览器空间及网络出口。
- **运行可追踪的网页任务**。使用兼容 OpenAI Chat Completions 的模型读取公开资料、测试你有权限的网页或处理工作流程。任务页会展示事件、工具回执和会话释放状态。
- **接入已有的 Agent**。通过工作台提供的 HTTP 或 Streamable HTTP MCP 调用浏览器工具。也可以在工作台配置定时任务，查看每次运行记录。

项目采用 React、Vite、Node.js 和 PostgreSQL。Web、API 与 Worker 由你部署，浏览器运行由 CapyBrowser 提供。模型服务可按需接入，服务用量按各供应商的规则计费。

## 快速开始

### Docker Compose

克隆仓库并进入项目目录。首次启动时复制配置模板。

```sh
git clone https://github.com/ct-jaryn/baizhi-cloud-browser-workbench.git
cd baizhi-cloud-browser-workbench
cp .env.example .env
```

填写 `.env` 中的四个字段。

| 字段 | 填写方式 |
| --- | --- |
| `APP_ADMIN_PASSWORD` | 工作台登录密码，至少 12 个字符 |
| `APP_SESSION_SECRET` | 会话签名密钥，至少 32 个字符，可用 `openssl rand -hex 32` 生成 |
| `POSTGRES_PASSWORD` | 为此部署设置的 PostgreSQL 密码，可用 `openssl rand -hex 24` 生成 |
| `COMPOSE_DATABASE_URL` | `postgresql://jaryn:你的数据库密码@postgres:5432/jaryn_cloud`，密码与上一项一致，URL 保留字符需编码 |

```sh
docker compose up --build -d
docker compose ps
curl --fail --retry 10 --retry-connrefused --retry-delay 1 http://127.0.0.1:7476/health
```

打开 [本机工作台](http://127.0.0.1:7476/)，使用管理员密码登录。Compose 会创建 PostgreSQL、运行迁移并启动 API 和 Worker，数据库和素材各有独立的持久卷。

### 本地开发

准备 Node.js 24（含 npm）和专用的 PostgreSQL 18 数据库。首次配置时复制 `.env.example` 为 `.env`，填写 `DATABASE_URL`、`APP_ADMIN_PASSWORD` 和 `APP_SESSION_SECRET`。原生启动使用 `DATABASE_URL`，Compose 使用上表中的 `COMPOSE_DATABASE_URL`。

```sh
npm ci
npm run db:migrate
npm run build:web
npm run start:api
```

在另一个终端进入同一目录，运行 `npm run start:worker`。打开 [本机工作台](http://127.0.0.1:7476/)。开发前端时可另开 `npm run dev:web`，在 [Vite 开发地址](http://127.0.0.1:5173/) 预览。

## 试用一次云浏览器

1. 在百智云云浏览器控制台获取自己的 API Key，将它配置为 `CAPYBROWSER_API_KEY`。也可以先配置 `BROWSER_SETTINGS_SECRET`，再到「运行配置 → 云浏览器连接」保存 Key。 [官方接入指南](https://capybrowser.app.baizhi.cloud/docs/installation.md)
2. 登录工作台，打开「云浏览器 → 手动会话」，用 `https://example.com/` 测试打开和观看页面。这个流程只需要云浏览器 Key。
3. 完成后在工作台结束会话，确认浏览器已释放。实际费用可在百智云云浏览器控制台查看。 [百智云云浏览器](https://www.baizhi.cloud/landing/capybrowser)

修改 `.env` 后，Compose 部署执行 `docker compose up -d --no-deps api worker` 以应用新环境变量，本地开发则重启 API 和 Worker。

要运行模型驱动的智能任务，选择支持 Chat Completions 和工具调用的模型，填写 `MODEL_API_URL`、`MODEL_API_KEY` 和 `MODEL_NAME`。如需暂停并在原会话接管，为 API 和所有 Worker 配置同一个至少 32 字节的 `TASK_EXECUTION_SECRET`。 [百智云模型商店](https://baizhi.cloud/landing/model-square) · [工作台使用指南](docs/usage.md)

## 文档

- [工作台使用指南](docs/usage.md)
- [HTTP、MCP 与外部 Agent 接入](docs/external-access.md)
- [部署配置与运行维护](docs/deployment.md)
- [架构与接口](docs/architecture.md)
- [CapyBrowser 集成](docs/capybrowser.md)
- [云浏览器容量与验收](docs/capacity.md)
- [部署备份与恢复](docs/deployment-recovery.md)

## 贡献与许可证

欢迎反馈自托管、云浏览器接入和工作台使用问题，也欢迎补充文档、测试和代码。 [贡献指南](CONTRIBUTING.md) · [安全问题报告](SECURITY.md)

项目源码采用 [AGPL-3.0-only](LICENSE)。从上游项目迁入的代码与站点规则在对应目录的 `SOURCE.md` 记录来源。
