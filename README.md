# Baizhi Cloud Browser Workbench

**English** · [简体中文](README.zh-CN.md)

Baizhi Cloud Browser Workbench is an open-source, self-hosted workspace for people and AI agents that use **CapyBrowser**, the cloud browser from Baizhi Cloud (长亭百智云). An agent can read a page, test a form, or run a scheduled workflow. You can watch the browser, take over when a site needs a login or confirmation, and inspect what happened after the task ends.

You host the React/Vite interface, Node.js API and worker, and PostgreSQL database. CapyBrowser runs the remote browsers. Manual browsing and external agents need a CapyBrowser API key for live sessions. Only tasks driven by the workbench's own model need a configured model provider. Cloud browser and model usage are billed by their respective providers.

[CapyBrowser product page](https://www.baizhi.cloud/landing/capybrowser) · [CapyBrowser console](https://capybrowser.app.baizhi.cloud/overview) · [Baizhi Cloud products](https://baizhi.cloud/)

## What can I use it for?

| Goal | How the workbench helps |
| --- | --- |
| Browse manually or sign in once for later tasks | Open an interactive cloud session and choose a browser profile and network route. Reuse the same profile after CapyBrowser confirms it was saved, while the site's login remains valid. |
| Collect public information or test a web workflow | Give a tool-calling model a goal on a site you can access. Run it once or on a schedule, then inspect the task events, individual actions and session release status. |
| Give an existing AI agent a browser | Keep the agent's own model and connect to the workbench over the Model Context Protocol (MCP) or HTTP. Use a task ID to track progress, inspect results and release the browser. |

<a name="快速开始"></a>

## Quick start

### Docker Compose

Clone the repository and create the deployment configuration.

```sh
git clone https://github.com/ct-jaryn/baizhi-cloud-browser-workbench.git
cd baizhi-cloud-browser-workbench
cp .env.example .env
```

Set these four values in `.env`.

| Variable | Value |
| --- | --- |
| `APP_ADMIN_PASSWORD` | A workbench login password of at least 12 characters. |
| `APP_SESSION_SECRET` | A persistent session signing secret of at least 32 characters. Generate one with `openssl rand -hex 32`. |
| `POSTGRES_PASSWORD` | A database password for this deployment. Generate one with `openssl rand -hex 24`. |
| `COMPOSE_DATABASE_URL` | `postgresql://jaryn:PASSWORD@postgres:5432/jaryn_cloud`. Replace `PASSWORD` with the database password and URL-encode any reserved characters. |

```sh
docker compose up --build -d
docker compose ps
curl --fail --retry 10 --retry-connrefused --retry-delay 1 http://127.0.0.1:7476/health
```

When the health endpoint returns `{"ok":true}`, open the workbench and sign in with `APP_ADMIN_PASSWORD`. Compose provisions PostgreSQL, runs the migrations, and starts the API and worker. Database records and uploaded assets have separate persistent volumes. [Open the local workbench](http://127.0.0.1:7476/)

<a name="本地开发"></a>

### Local development

Install Node.js 24 with npm and create a dedicated PostgreSQL 18 database. Copy `.env.example` to `.env` and set `DATABASE_URL` to that database. Also set `APP_ADMIN_PASSWORD` and `APP_SESSION_SECRET` as above. Native processes read `DATABASE_URL`, while Compose reads `COMPOSE_DATABASE_URL`.

```sh
npm ci
npm run db:migrate
npm run build:web
npm run start:api
```

Run `npm run start:worker` in a second terminal in the same directory. Open the workbench on port 7476. For UI development, run `npm run dev:web` and open the Vite preview. [Local workbench](http://127.0.0.1:7476/) · [Vite preview](http://127.0.0.1:5173/)

## Try a cloud browser

1. Get a CapyBrowser API key from the console and set `CAPYBROWSER_API_KEY`. To save it through the UI instead, configure the same `BROWSER_SETTINGS_SECRET` on the API and worker, then open **运行配置 → 云浏览器连接** (Runtime settings → Cloud browser connection). [Provider setup guide](https://capybrowser.app.baizhi.cloud/docs/installation.md)
2. Sign in and open **云浏览器 → 手动会话** (Cloud browser → Manual session). Open `https://example.com/` and check that you can see the page. A manual session needs only the cloud browser key.
3. End the session in the workbench and check that the browser was released. Usage charges are available in the provider console. [CapyBrowser console](https://capybrowser.app.baizhi.cloud/overview)

After editing `.env`, apply it with `docker compose up -d --no-deps api worker`, or restart the API and worker for a native deployment.

To have the workbench run tasks with a model, set `MODEL_API_URL`, `MODEL_API_KEY` and `MODEL_NAME` for an OpenAI-compatible Chat Completions model that supports tool calls. To pause a task for human takeover and resume in the same browser, configure the same `TASK_EXECUTION_SECRET` of at least 32 bytes on the API and every worker. [Baizhi Cloud model catalog](https://baizhi.cloud/landing/model-square) · [Workbench user guide (中文)](docs/usage.md)

## Connect an AI agent

Point a Streamable HTTP MCP client at `/mcp` on your workbench and send a workbench access token in `Authorization: Bearer <token>`. A client that speaks stdio can use the included bridge. Start with `tools/list` to inspect tool names and arguments. HTTP clients can inspect `GET /api/agent/catalog` and call tools via `POST /api/agent/call`. [Agent quickstart](docs/agent-quickstart.md) · [Access tokens, stdio and HTTP examples (中文)](docs/external-access.md)

A typical run calls `task_begin`, then `task_start`, uses tools such as `read_page`, and finishes with `task_end`. Keep the task ID and check `task_status` until `browser.status` is `released`. To verify a configured deployment end to end, `npm run deployment:browser-smoke` exercises a real cloud browser and checks release. The guide lists the required credentials and the cloud usage involved. [Browser smoke test (中文)](docs/external-access.md#验收外部浏览器任务)

## Documentation

| Guide | Covers |
| --- | --- |
| [Workbench user guide (中文)](docs/usage.md) | Manual sessions, tasks, schedules and human takeover |
| [Agent quickstart (English)](docs/agent-quickstart.md) · [External access (中文)](docs/external-access.md) | MCP, HTTP, permissions and task lifecycle |
| [Deployment (中文)](docs/deployment.md) · [Backup and recovery (中文)](docs/deployment-recovery.md) | Configuration, health checks, persistent data and restores |
| [Architecture (中文)](docs/architecture.md) · [CapyBrowser integration (中文)](docs/capybrowser.md) | Services, APIs, browser profiles and provider responsibilities |
| [Capacity and verification (中文)](docs/capacity.md) | Worker concurrency, cloud browser limits and acceptance checks |

## Contributing and license

Issues, documentation improvements, tests and code contributions are welcome. Use the project's security reporting channel for vulnerabilities. [Contributing (中文)](CONTRIBUTING.md) · [Security policy (中文)](SECURITY.md)

The source code is licensed under the GNU Affero General Public License v3.0 only. Imported code and site rules include provenance in the relevant directory's `SOURCE.md`. [AGPL-3.0-only license](LICENSE)
