# 部署备份与恢复

这套流程用于将一套独立部署恢复到新的数据库和私有对象目录。恢复点由同一停机窗口内的 PostgreSQL 数据和对象字节组成，包括数据库内的历史记录、图片原件和已缓存的外部知识库媒体。按工作区选择性迁移可使用工作台备份。 [工作台备份](usage.md#业务备份和整套部署恢复)

## 准备恢复材料

- 记录生成备份时的应用版本、部署环境和日期。第一次恢复用同一版本，再按正常流程升级。
- 主机运行方式使用 Node.js 24、与仓库锁文件匹配的依赖和 PostgreSQL 客户端工具。本仓 Compose 使用 PostgreSQL 18。源数据库、备份、目标数据库与客户端使用相同主版本。将 `pg_dump`、`pg_restore` 和 `psql` 加入 `PATH`，或将 `PG_BIN_DIR` 设置为这些工具所在的绝对目录。可用工具各自的 `--version` 核对版本。
- 在项目目录的 `.env` 或部署环境中配置正确的 `DATABASE_URL`。通过直连地址以数据库所有者身份访问 PostgreSQL。恢复目标为新建的专用数据库。若源部署使用自定义 schema，先在目标建一个空的同名 schema，并设置目标连接以它为当前 schema。默认使用 `public`。
- 有对象的部署设置 `ASSET_OBJECT_DIRECTORY`。备份时指定当前 API 和全部 Worker 共同挂载的实际对象目录，恢复时指定空或待创建的私有目录。在 POSIX 主机上保持目录权限 `0700`、文件权限 `0600`，恢复后的 API 和 Worker 需能读写。
- 在对象目录和代码仓库外准备私有归档位置。源端为导出的数据库和对象副本预留空间。目标端还需存放恢复后的数据库、WAL、对象副本和恢复临时文件。以隔离演练测得的峰值为下次窗口预留预算。归档含业务原文、源地址及敏感数据库记录，应加密保存并限制访问权限，通过可信渠道交接归档及校验回执。

在密钥管理系统内保留恢复所需的密钥和目标环境配置。`.env` 和环境变量本身需另行保管。归档保留数据库中的加密记录，备份与恢复命令会使用环境中的原密钥验证实际存在的加密记录。

| 需要恢复的内容 | 单独保管的配置 |
| --- | --- |
| 工作台已保存的云浏览器 API Key | 与源环境一致的 `BROWSER_SETTINGS_SECRET` |
| 保存的工作区模型连接 | `MODEL_SETTINGS_SECRET` 及对应的 `MODEL_ALLOWED_ORIGINS` |
| 已保存的外部知识库来源认证 | `EXTERNAL_KB_ENCRYPTION_KEY` 及对应的 `EXTERNAL_KB_ALLOWED_ORIGINS` |
| 加密的任务检查点 | `TASK_EXECUTION_SECRET`，在 API 与全部 Worker 中保持一致 |
| 目标部署登录和服务访问 | 按目标环境设置 `APP_ADMIN_PASSWORD`、新的 `APP_SESSION_SECRET`、数据库连接、百智云与模型服务凭据、HTTPS 来源配置 |

## 停止源部署的写入

1. 进入维护窗口，暂停自动化计划，停止外部工具和工作台新增任务。到「发文 → 稿件计划」停止尚未启动的预约批次，并在「写作计划」暂停或停止启用中的计划。通知正在使用接管链接的操作者先在百智云页面交还浏览器。保留管理入口，供查询和收尾。
2. 处理排队和执行中的任务，确认没有待运行的采集、整理或发文请求。对已有云会话，在任务详情核对实际释放。遇到「释放待确认」仍需继续核对。曾提交或结果待核验的发文按原回执处理。
3. 停止源 API 和全部 Worker 实例，确认没有其他进程写入同一个数据库或对象目录。保留 PostgreSQL 运行。
4. 完成归档校验后，再决定是否恢复源部署的流量。迁移切换期间只保留一侧负责实际调度和提交。

如果维护命令报告 `deployment_not_quiescent`，按提示的类别继续收尾。源部署需要重新启动才能处理业务时，保持新增入口关闭，处理完成后再次停止进程。

| 提示类别 | 收尾操作 |
| --- | --- |
| `activeTasks`、`activeJobs`、`pendingToolDeliveries` | 完成或停止原任务。待核验网页写入按原动作回执核对。 |
| `unreleasedBrowsers`、`inFlightBrowserHandoffs`、`inFlightBrowserEgress` | 完成人工交还与出口操作，核对原会话已释放。会话到期仍需核对释放。 |
| `pendingScheduleRuns`、`activeCollectionRuns`、`activeCollectionSources` | 暂停计划，完成或停止已经启动的轮次与采集批次。 |
| `inFlightPublishing`、`activePublishingPlanRuns` | 处理在途提交，按原任务和平台记录核验结果。完成或停止发文批次，核对最后一个任务的浏览器已释放。仍在等待预约或已暂停但未结束的批次也需停止。 |
| `activePublishingWritingPlans` | 暂停或停止启用中的写作计划。待已入队的写作及自动发布完成或取消，核对原回执和浏览器释放后再归档。 |
| `inFlightExternalSyncs` | 等待外部知识库同步完成，暂停新的同步。 |

## 主机部署

在项目根目录执行以下命令。用部署的进程管理器停止 API 和全部 Worker 后再执行备份。`--output` 指向尚未创建的归档目录，父目录应已存在并允许当前用户写入。

```sh
npm run deployment:backup -- --output /secure-backups/jaryn-2026-11-18
npm run deployment:verify -- --archive /secure-backups/jaryn-2026-11-18
```

备份输出目录已存在时，命令会拒绝覆盖。备份中断后，使用校验命令核对原目录。校验失败时，使用新的输出目录重新备份。

按归档目录整体复制和保管，保留 `manifest.json`、`database.dump`、`objects/` 及原有私有权限。`deployment:verify` 在本地校验数据库导出与对象的大小和 SHA-256，并使用 `pg_restore` 核对导出清单中的工作台结构。恢复会执行归档中的 SQL，归档应来自受信任的部署。校验通过后，可用一套隔离数据库和对象目录执行恢复演练。 [PostgreSQL 归档恢复说明](https://www.postgresql.org/docs/18/app-pgrestore.html)

恢复前将归档复制到目标主机的私有位置，并准备专用、空的目标数据库和私有对象目录。确认实际生效的 `DATABASE_URL` 和 `ASSET_OBJECT_DIRECTORY` 指向该目标。运行中的源数据库和原对象目录保留供回滚。目标 API 和 Worker 保持停止。

```sh
npm run deployment:verify -- --archive /secure-backups/jaryn-2026-11-18
npm run deployment:restore -- --archive /secure-backups/jaryn-2026-11-18
npm run db:migrate
```

恢复过程中，数据库在导入业务数据的同一事务中记录导入结果。完成原密钥验证和旧任务停用后才允许 API、Worker 和迁移进程启动。恢复会在目标对象卷写入私有配对文件 `.jaryn-recovery.json`，对象卷迁移时一并保留。

中断后以同一归档、同一目标和相同配置重跑恢复命令。已完成的同一恢复返回原回执。如果报 `deployment_lock_busy`，检查 API、Worker、迁移和其他维护进程是否仍在使用当前数据库。若报 `deployment_target_not_empty`，另建专用空数据库。若运行时报告 `deployment_restore_pending`，先完成原恢复。若报 `deployment_restore_location`，核对目标数据库与对象目录是否仍为原恢复配对。

原对象校验失败时，核对 `ASSET_OBJECT_DIRECTORY` 是否确实指向源部署使用的目录，并从可信副本核对缺失或损坏的文件。曾恢复过的源部署如果使用对象目录，再次备份时也会核对该目录内的 `.jaryn-recovery.json`。目标对象目录已占用时，使用专用空目录开始新的恢复，或按原归档和目标重试未完成的恢复。

## Docker Compose 部署

`recovery` 服务由 `recovery` profile 按需运行，内置 Node.js 24 和 PostgreSQL 18 客户端。Compose 部署的对象卷挂载到 `/var/lib/jaryn/objects`，保持私有权限 `0700`。外部归档目录应当对容器运行用户（UID `1000`）可读写。用于校验和恢复的归档可只读挂载。

在源项目构建恢复镜像并完成前述收尾。停止 API 和全部 Worker，保留 `postgres` 服务。若源部署指定了项目名或环境文件，以下命令沿用同一 `-p` 和 `--env-file`。从当前项目挂载外部归档目录执行备份，然后校验。

```sh
docker compose --profile recovery build recovery
docker compose stop api worker
docker compose --profile recovery run --rm --no-deps \
  -v /protected/archives:/backups:rw recovery backup --output /backups/jaryn-2026-11-18
docker compose --profile recovery run --rm --no-deps \
  -v /protected/archives:/backups:ro recovery verify --archive /backups/jaryn-2026-11-18
```

在目标主机准备独立的 Compose 项目名和私有 `.env`。为目标设置配套的 `POSTGRES_PASSWORD`、`COMPOSE_DATABASE_URL` 及恢复所需的配置。如果源与目标在同一主机，给目标设置独立的 `WEB_PORT`。将已校验的归档放入目标主机的外部归档目录。

先启动新的 `postgres` 服务，确认健康后再执行恢复。首次恢复前保持目标数据库、对象卷为空，先运行 `restore`，再启动应用服务。

```sh
docker compose -p jaryn-cloud-restore --env-file /secure/jaryn-restore.env --profile recovery build api recovery
docker compose -p jaryn-cloud-restore --env-file /secure/jaryn-restore.env up -d postgres
docker compose -p jaryn-cloud-restore --env-file /secure/jaryn-restore.env ps postgres
docker compose -p jaryn-cloud-restore --env-file /secure/jaryn-restore.env --profile recovery \
  run --rm --no-deps -v /protected/archives:/backups:ro recovery restore --archive /backups/jaryn-2026-11-18
```

恢复成功后先运行目标版本的数据库迁移，再按下节启动和验证目标 API，最后启动目标 Worker。各命令沿用同一个目标 `-p` 和 `--env-file`。

```sh
docker compose -p jaryn-cloud-restore --env-file /secure/jaryn-restore.env run --rm --no-deps migrate
docker compose -p jaryn-cloud-restore --env-file /secure/jaryn-restore.env up -d --no-deps api
```

```sh
docker compose -p jaryn-cloud-restore --env-file /secure/jaryn-restore.env up -d --no-deps worker
```

## 恢复后验证

1. 先启动目标 API，限制入口流量，并用目标管理员凭据登录。核对工作区、任务历史、知识文档、记忆、采集记录与发文状态。在「运行配置 → 云浏览器并发」核对恢复的工作区上限及目标环境的供应商上限，并分别核对「模型 Token 预算」和「百智云积分预算」的月度额度与当期用量。抽查图片原件与已有媒体缓存能下载。
2. 恢复会停用自动化计划，撤销旧的外部接入授权与登记密钥。逐项检查账号、模型版本、Profile、出口和目标环境配置后，再启用需要的计划。外部工具用新的登记密钥申请接入，获批后再使用。正常部署将用于本地测试的 `EXTERNAL_ACCESS_TOKEN` 留空。
3. 核对百智云账号及云端 Profile 归属。数据库中的引用需对应供应商侧仍可用的资源。云会话和云端 Profile 内容由供应商管理。恢复会保留旧任务、已记录的账单和待核验结果，将过期且悬而未决的人工处理或出口切换记为未知，并撤销未执行的发文授权。旧会话不再自动轮询计费，可按需要从供应商侧核对。
4. 核对任务与原发文回执后，再启动 Worker 并恢复流量。记录恢复验收结果及归档位置。保留切换前的应用版本、数据库、对象卷和已校验归档。目标验收通过，且有另一份经恢复验证的归档可供回滚后，再按保留策略淘汰旧副本。
