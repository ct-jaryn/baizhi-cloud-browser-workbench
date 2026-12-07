# Baizhi 云浏览器工作台

[English](README.md) · **简体中文**

Baizhi 云浏览器工作台是一个可自托管的开源项目，让人和 AI Agent 都能使用长亭百智云的 **CapyBrowser 云浏览器**。你可以让 Agent 读取网页、测试表单或定时执行网页任务。需要登录或确认时，可以观看并接手原浏览器，任务结束后还可以查看每一步的执行记录。

你部署 React/Vite 界面、Node.js API 与 Worker，以及 PostgreSQL 数据库。远程浏览器由 CapyBrowser 运行。手动操作或外部 Agent 启动真实会话都需要 CapyBrowser API Key。只有使用工作台内置的模型执行任务时才需要额外配置模型服务。云浏览器和模型用量按各供应商的规则计费。

[了解百智云云浏览器](https://www.baizhi.cloud/landing/capybrowser) · [云浏览器控制台](https://capybrowser.app.baizhi.cloud/overview) · [探索长亭百智云产品](https://baizhi.cloud/)

## 可以做什么

| 目标 | 工作台怎么用 |
| --- | --- |
| 手动浏览，或保存登录状态供后续任务使用 | 打开可交互的云会话，按需选择浏览器空间和网络出口。CapyBrowser 确认空间保存成功后，下次选择同一空间即可复用仍有效的站点登录状态。 |
| 采集公开资料，或测试自己有权限的网页流程 | 把目标交给支持工具调用的模型，可执行一次或设为定时任务。任务详情里能查看事件、每一步操作和会话释放状态。 |
| 给已有的 AI Agent 接入浏览器 | Agent 沿用自己的模型，通过模型上下文协议（Model Context Protocol，MCP）或 HTTP 调用工作台。用同一任务 ID 查看进度、核对结果并释放浏览器。 |

## 快速开始

### Docker Compose

克隆仓库，创建部署配置。

```sh
git clone https://github.com/ct-jaryn/baizhi-cloud-browser-workbench.git
cd baizhi-cloud-browser-workbench
cp .env.example .env
```

在 `.env` 中设置以下四项。

| 配置项 | 填写方式 |
| --- | --- |
| `APP_ADMIN_PASSWORD` | 工作台登录密码，至少 12 个字符。 |
| `APP_SESSION_SECRET` | 持久保存的会话签名密钥，至少 32 个字符。可用 `openssl rand -hex 32` 生成。 |
| `POSTGRES_PASSWORD` | 为本次部署设置的数据库密码。可用 `openssl rand -hex 24` 生成。 |
| `COMPOSE_DATABASE_URL` | `postgresql://jaryn:PASSWORD@postgres:5432/jaryn_cloud`，将 `PASSWORD` 替换为上面的数据库密码，并按 URL 规则编码保留字符。 |

```sh
docker compose up --build -d
docker compose ps
curl --fail --retry 10 --retry-connrefused --retry-delay 1 http://127.0.0.1:7476/health
```

健康检查返回 `{"ok":true}` 后，打开工作台并使用 `APP_ADMIN_PASSWORD` 登录。Compose 会创建 PostgreSQL、运行迁移，再启动 API 和 Worker。数据库和上传素材分别保存在独立的持久卷中。[打开本机工作台](http://127.0.0.1:7476/)

### 本地开发

安装 Node.js 24（含 npm），创建专用的 PostgreSQL 18 数据库。复制 `.env.example` 为 `.env`，将 `DATABASE_URL` 指向这个数据库，并按上表设置 `APP_ADMIN_PASSWORD` 和 `APP_SESSION_SECRET`。原生进程读取 `DATABASE_URL`，Compose 读取 `COMPOSE_DATABASE_URL`。

```sh
npm ci
npm run db:migrate
npm run build:web
npm run start:api
```

在另一个终端进入同一目录，运行 `npm run start:worker`，再打开 7476 端口的工作台。开发界面时可另开 `npm run dev:web`，在 Vite 中预览。[本机工作台](http://127.0.0.1:7476/) · [Vite 开发地址](http://127.0.0.1:5173/)

## 试用一次云浏览器

1. 从百智云云浏览器控制台获取 API Key，配置为 `CAPYBROWSER_API_KEY`。如果希望在界面保存凭据，先为 API 和 Worker 配置相同的 `BROWSER_SETTINGS_SECRET`，再到「运行配置 → 云浏览器连接」保存。[供应商接入指南](https://capybrowser.app.baizhi.cloud/docs/installation.md)
2. 登录工作台，进入「云浏览器 → 手动会话」，打开 `https://example.com/` 并确认能看到页面。手动会话只需要云浏览器 Key。
3. 在工作台里结束会话，确认浏览器已释放。实际用量和费用可在供应商控制台查看。[云浏览器控制台](https://capybrowser.app.baizhi.cloud/overview)

修改 `.env` 后，Compose 部署执行 `docker compose up -d --no-deps api worker` 以应用配置，本地原生部署则重启 API 和 Worker。

如需让工作台的模型执行任务，选择兼容 OpenAI Chat Completions 且支持工具调用的模型，填写 `MODEL_API_URL`、`MODEL_API_KEY` 和 `MODEL_NAME`。要暂停任务以便人工接管，并在原会话恢复执行，请为 API 和所有 Worker 配置相同的 `TASK_EXECUTION_SECRET`，至少 32 字节。[百智云模型商店](https://baizhi.cloud/landing/model-square) · [工作台使用指南](docs/usage.md)

## 接入 AI Agent

支持 Streamable HTTP 的 MCP 客户端连接工作台的 `/mcp`，在 `Authorization: Bearer <token>` 中传入工作台访问令牌。只支持 stdio 的客户端可以使用仓库自带的桥接脚本。先用 `tools/list` 查看工具名称和参数。HTTP 客户端可用 `GET /api/agent/catalog` 查看目录，用 `POST /api/agent/call` 调用工具。[Agent 快速接入（英文）](docs/agent-quickstart.md) · [访问令牌、stdio 和 HTTP 示例](docs/external-access.md)

一次典型调用从 `task_begin` 登记任务开始，用 `task_start` 启动浏览器，再用 `read_page` 等工具操作页面。结束时调用 `task_end`，用保留的任务 ID 查询 `task_status`，直到 `browser.status` 成为 `released`。配置好服务后，运行 `npm run deployment:browser-smoke` 可用一次真实云会话验证操作和释放。所需凭据和云服务用量见[外部浏览器任务验收](docs/external-access.md#验收外部浏览器任务)。

## 文档

| 指南 | 主要内容 |
| --- | --- |
| [工作台使用指南](docs/usage.md) | 手动会话、任务、定时计划和人工接管 |
| [Agent 快速接入（英文）](docs/agent-quickstart.md) · [外部接入](docs/external-access.md) | MCP、HTTP、权限和任务生命周期 |
| [部署配置](docs/deployment.md) · [备份与恢复](docs/deployment-recovery.md) | 配置、健康检查、数据持久化和恢复 |
| [架构与接口](docs/architecture.md) · [CapyBrowser 集成](docs/capybrowser.md) | 服务、API、浏览器空间与供应商职责 |
| [容量与验收](docs/capacity.md) | Worker 并发、云浏览器额度与验收检查 |

## 贡献与许可证

欢迎提交可复现的问题、文档改进、测试和代码。漏洞请通过项目的安全报告渠道反馈。[贡献指南](CONTRIBUTING.md) · [安全问题报告](SECURITY.md)

项目源码采用 GNU Affero General Public License v3.0 only。迁入的代码和站点规则在对应目录的 `SOURCE.md` 记录来源。[AGPL-3.0-only 许可证](LICENSE)
