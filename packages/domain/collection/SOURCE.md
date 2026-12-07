# 采集来源与适配

源项目为 [Jaryn Browser Agent `d062bbe`](https://github.com/ct-jaryn/jaryn-browser-agent/tree/d062bbeafb58609250ef8d6c083f1892ab9efadb)，许可证 AGPL-3.0-only。以下模块为配置、质量检查和运行行为的依据：

- [`validation.js`](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/collection/validation.js) 和 [`dedupe.js`](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/collection/dedupe.js) 的字段类型、规范化、明确主机和复合身份。
- [`models.js`](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/collection/models.js) 和 [`runner.js`](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/collection/runner.js) 的数据集、字段版本、来源检查点、写入策略和批次恢复。
- [`query.js`](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/collection/query.js) 和 [`csv.js`](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/collection/csv.js) 的来源、字段查询和 CSV 表格公式保护。

云端将批次绑定工作区和配置快照，每条来源派发独立工作台任务。派发回执不明时使用该来源、该轮次的原请求键找回同一任务。恢复批次时保留已处理的成功来源，并为停止或失败的来源生成独立新轮次。记录提交、去重和来源统计在同一 PostgreSQL 事务中完成。单字段唯一约束与身份字段类型随初始 Schema 固定，组合身份可从一至三个字段构成。

采集入口只接受公开 HTTP(S) 地址。工具层须对白名单主机、重定向后的页面和工具可用范围逐次检查。此模块不发起网络访问。当前导出为限定大小的独立快照，按 `schemaVersion` 映射同一批记录并报告是否还有数据。原版内置采集定时器由后续的自动化派发整合承接。
