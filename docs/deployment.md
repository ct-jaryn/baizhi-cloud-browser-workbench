# 部署配置与运行维护

首次启动见 [中文 README](../README.zh-CN.md#快速开始)。工作台由 API 和 Worker 组成，同一部署使用相同的应用版本与 PostgreSQL。Compose 默认启动一个 Worker，将 API 映射到宿主机回环地址，并独立保存数据库和素材数据。

## 配置

| 配置 | 用途 |
| --- | --- |
| `DATABASE_URL` | 本机运行时使用。Compose 使用 `COMPOSE_DATABASE_URL`，其中的主机名为 `postgres` |
| `APP_ADMIN_PASSWORD`、`APP_SESSION_SECRET` | 管理员密码和会话签名密钥 |
| `APP_LOGIN_SESSION_HOURS` | 密码登录有效期，单位为小时，接受 1–2160 的整数，默认 720（30 天） |
| `APP_PUBLIC_ORIGIN`、`APP_COOKIE_SECURE` | 对外提供服务时设置为实际的 HTTPS 来源和 `1` |
| `CAPYBROWSER_API_KEY`、`BROWSER_SETTINGS_SECRET` | 通过环境变量配置百智云 API Key，或给 API 与 Worker 提供同一密钥以启用页面保存 |
| `MODEL_API_URL`、`MODEL_API_KEY`、`MODEL_NAME` | 使用兼容 Chat Completions 的模型。供应商根地址含 `/v1` 时保留该路径 |
| `MODEL_SETTINGS_SECRET`、`MODEL_ALLOWED_ORIGINS` | 工作区可保存模型连接所需的共享加密密钥和精确来源白名单 |
| `TASK_EXECUTION_SECRET` | API 与全部 Worker 共用的检查点加密密钥，用于智能任务暂停与接管 |
| `ASSET_OBJECT_DIRECTORY` | 原生部署的私有对象目录，API 与 Worker 共用。Compose 自动挂载对象卷 |
| `EXTERNAL_ACCESS_TOKEN` | 直接预授权外部工具的令牌，适合隔离的本地测试 |

密码登录后，同一浏览器重新打开工作台会继续使用会话，直到退出或达到本次登录的固定期限。退出登录会清除当前浏览器的会话 Cookie。修改时长从下次密码登录生效，升级前已登录的浏览器沿用原到期时间。重启或更新服务时保留 `APP_SESSION_SECRET` 可以延续已有会话，轮换该密钥会使现有会话失效。嵌入工作台的交接登录仍为 8 小时。

浏览器设置、模型设置、检查点的加密密钥应分别生成并持久保存，每个至少 32 字节。Compose 仅向 Worker 传入部署模型密钥，API 通过配置状态展示模型入口。通过 HTTPS 反向代理部署时，由代理终止 TLS，保留产品对外的 Origin，允许任务事件流和大文件传输。

## 部署形态

`APP_EDITION=internal` 是默认设置，提供任务工作台、云浏览器、自动化、采集、发文、资料库和固定令牌的外部接入。`APP_EDITION=full` 额外开放外部接入审批、运维只读 MCP、外部模型委托、额度与成本，以及工作区备份恢复。能力一览见[架构文档](architecture.md#部署形态)。

## 运行检查

| 入口 | 检查项 |
| --- | --- |
| `GET /healthz` | API 进程是否响应 |
| `GET /health` | API 能否读取 PostgreSQL 的部署容量数据 |
| 「运行配置 → 云浏览器并发」 | 在线 Worker、接单余量、等待名额、释放待确认 |
| `GET /metrics` | 队列、运行、收尾、Worker 与账务待确认计数 |

启用 `/metrics` 需要至少 24 字节的 `METRICS_TOKEN`。抓取时通过 `Authorization: Bearer <METRICS_TOKEN>` 提供令牌。启动真实云浏览器前，请核对百智云账号额度和部署侧的 `CAPYBROWSER_PROVIDER_LIMIT`。需要扩容时，依据[容量预检](capacity.md#compose-部署预检)设置 Worker 副本数和数据库连接预算。

## 升级和备份

升级前处理在途任务并暂停新任务，备份 PostgreSQL 及私有对象。停止原版本 API 与所有 Worker 后运行数据库迁移，再启动同一新版本的 API 与 Worker。

Compose 环境可使用以下命令升级运行中的项目。请沿用原项目名、Compose 文件和私有环境文件。

```sh
docker compose stop api worker
docker compose up -d postgres
docker compose build api
docker compose run --rm --no-deps migrate
docker compose up -d --no-deps api worker
docker compose ps
```

整套部署备份与恢复需要 PostgreSQL、对象目录与单独保管的密钥。迁移单个工作区可使用工作台里的资料库、素材或发文快照。 [部署备份与恢复](deployment-recovery.md) · [工作台备份](usage.md#业务备份和整套部署恢复)

## 嵌入外部工作台

自托管部署可以独立使用密码登录。需要由其他工作台提供身份时，双方配置相同的至少 32 字节的 `OPS_SESSION_SECRET`，并约定 `OPS_PRODUCT_SLUG` 和 `OPS_REQUIRED_SCOPE`。把壳层的 HTTPS 来源加入 `APP_FRAME_ANCESTORS`。 `APP_PUBLIC_ORIGIN` 使用本产品自己的外部地址。 [交接协议](architecture.md#统一工作台登录)
