# 自动化来源与行为

源项目为 [Jaryn Browser Agent 基线 `d062bbe`](https://github.com/ct-jaryn/jaryn-browser-agent/tree/d062bbeafb58609250ef8d6c083f1892ab9efadb)，许可证 AGPL-3.0-only。此模块依据以下原路径的业务行为重写时钟、计划和派发。云端以工作区为边界，用 PostgreSQL 保留轮次和可靠派发请求。

- [`management/relay/lib/cron.js`](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/cron.js)、[`shared/automation/cron.mjs`](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/shared/automation/cron.mjs) 的五段 cron、日/周同时受限时按或逻辑匹配、随机窗口和间隔。
- [`management/relay/lib/random-plan.js`](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/random-plan.js) 的已公布槽位、当日消费上限、手动执行不消费槽位。
- [`management/relay/lib/scheduler.js`](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/scheduler.js)、[`management/relay/lib/console/schedule.js`](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/console/schedule.js) 的同一计划避免重叠、启停、手动触发、恢复和执行历史。
- [`management/relay/lib/console/schedule.js`](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/console/schedule.js)、[`management/relay/lib/aggregate-orchestrator.js`](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/aggregate-orchestrator.js) 的组合计划成员数量和整组触发。云端成员调度经过共享任务队列、浏览器空间占用检查和全局会话配额。源项目的设备分组、设备前置等待和特定设备故障判定属于桌面执行方式。

cron 和随机时段采用计划保存的 IANA 时区。夏令时跳过的本地时刻不触发，重复出现的本地时刻取第一遍。等间隔按实际经过分钟数推进。停机跨过多个周期后，cron 和等间隔只补一个到期触发。错过当天随机时窗时，记录跳过并计算下一合法槽位。人工启动可以在计划停用时执行，保持原计划的下次时间。在事务中同步推进定时触发时间并登记派发请求。派发进程恢复后用原 idempotencyKey 找到同一个智能任务。

组合计划接受 2 到 8 套方案。每套方案保存独立名称、任务目标，可覆盖计划默认的浏览器空间和出口线路。顺序轮换从第一套方案开始，随机轮换每轮使用每套方案一次且相邻两轮交接时避免重复。修改成员或执行方式从新一轮开始，修改计划的其他字段保留轮换位置。全部派发在同一个事务登记整组独立任务，执行并发度取决于工作区会话容量与空间占用。每个成员返回相同的批次 ID、批次大小及自身选项和任务 ID。手动启动返回首个成员，它的运行 ID 也用作批次 ID。

只要之前任一成员仍在排队、执行或清理浏览器，后续触发就记录一次跳过。跳过不会推进轮换，也没有批次或成员记录。每条已登记的任务保留触发时的方案内容和幂等标识，重试沿用该记录。

按平台及账号的发布调度、采集调度和原系统的无限循环看门狗由后续业务模块迁移。
