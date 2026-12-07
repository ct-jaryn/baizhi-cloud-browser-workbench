# 站点规则来源

本站点规则和模式保留 `ct-jaryn/jaryn-browser-agent` 贡献者的内容，迁移基线为 [`d062bbeafb58609250ef8d6c083f1892ab9efadb`][base]，沿用仓库 AGPL-3.0-only 许可。

| 迁入内容 | 原始路径 |
| --- | --- |
| 16 个内置站点的规则全文、版本、域名与定位提示 | [site-packs.js][packs] |
| 微博写作要求 | [weibo-writing.js][weibo] |
| 18 个内置模式和中英文站点关键词、只读意图判断 | [mode-plugins.js][modes] |
| X 发帖场景和妙响音乐创作场景的规则与模式 | [X pack.json][x]、[妙响 pack.json][music] |
| 历史发布能力状态 | [原发布平台目录][platforms] |

`builtin-packs.ts`、`builtin-modes.ts` 和 `scenarios.ts` 只包含声明式定义和意图识别。原场景包的桌面脚本由原仓库维护。妙响云端单曲入口见 [MCP 客户端](../../../scripts/miaoxiang-song.mjs)。`index.ts` 用当前页面主机和明确的任务模式筛选规则，向外部工具附加当前接口说明。原规则中的提交或页面核验判断仍受本项目的任务授权和回执约束。原平台状态对应旧路径的验收口径，云端实际发布状态独立记录。

[base]: https://github.com/ct-jaryn/jaryn-browser-agent/tree/d062bbeafb58609250ef8d6c083f1892ab9efadb
[packs]: https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/agent/site-packs.js
[modes]: https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/agent/mode-plugins.js
[weibo]: https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/weibo-writing.js
[x]: https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/plugins/x/pack.json
[music]: https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/plugins/douyin-music/pack.json
[platforms]: https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/constants.js
