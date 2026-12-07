# 受控发布契约来源

这些纯函数沿用 `ct-jaryn/jaryn-browser-agent` 的历史平台适配与回执语义，源码基线为 `d062bbeafb58609250ef8d6c083f1892ab9efadb`，许可为 AGPL-3.0-only。[原项目](https://github.com/ct-jaryn/jaryn-browser-agent/tree/d062bbeafb58609250ef8d6c083f1892ab9efadb)

| 本目录 | 对应历史实现 |
| --- | --- |
| `platforms.ts` | [平台目录](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/constants.js) · [编辑器适配](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/browser-adapters.js) · [CSDN](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/csdn.js) |
| `evidence.ts` | [平台回执](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/receipts.js) · [完成证据](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/completion-evidence.js) · [正文指纹](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/content-dedupe.js) |
| `submission.ts` | [发布工具与许可](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/tools.js) · [富文本源格式检查](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/rich-text-format.js) |

适配器的 `baseline` 对应旧路径的状态。当前云端实测以独立的 `cloud` 字段记录。CSDN、头条号等编辑规则保留历史选择器和用户授权边界。当前正文检查比较精确文本和换行，识别常见富文本源标记。完整 CommonMark 与公开文章 DOM 结构核验留在后续 CSDN 作品认领迁移中。[结构证据来源](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/markdown-evidence.js)

`PreparedEditorObservation` 和 `PublicationObservation` 的来源字段由工作进程在经过授权的固定页面读取后赋值。服务端仍须在动作派发前持久登记稿件、轮次、内容版本和一次性提交许可，受控核验从账本读取原账号、原提交时间与作品列表基线。测试平台仅供夹具验证。
