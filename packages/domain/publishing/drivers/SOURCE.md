# CSDN 受控取证与提交

固定读取器基于原项目 `d062bbeafb58609250ef8d6c083f1892ab9efadb`，许可沿用 AGPL-3.0-only。它保留 CSDN 创作后台、本人作品列表、提交受理页和原编辑器文档模型，也保留标签已选项、动态必填项、卡片状态及阻断信号的读取规则。[CSDN 适配](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/csdn.js) · [编辑器模型](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/editor-model.js) · [页面证据](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/publishing/dom-signals.js)

工作进程从本人创作后台取基线，读取当前稿件与发布设置后申请持久的一次性许可。通过许可后的点击依赖同一次云浏览器连接保存的元素引用，再次读取同一账号、正文、标签与必填项，并确认仍是同一个按钮。一旦申请派发，停止或未知回执沿用原记录，只读核对。

驱动当前适用于已准备好的无附件 Markdown 编辑器。准备正文和标签的自动化、云端真实账号与多个编辑器版本验证由后续接入完成。接口层仅能通过工作进程调用专用能力。受控任务还需要在队列和浏览器执行层限制通用写入。离线夹具通过本地 Chrome 拦截测试域名请求，覆盖账号与作品列表归属、正文读回、按钮替换、单次可信点击和提交受理页。

## 掘金受控发文

掘金使用原项目的固定编辑器规则和 CodeMirror 5 接口准备新稿。原云会话与原草稿编号在交还前保存。工作进程核对原账号、原稿 Markdown、当前分类和选中标签，在领用持久许可后才尝试一次原生点击。浏览器在点击事件内重新读取当前设置。受理证据须来自已授权的原掘金草稿受理页，取得可信作品编号后，可在独立只读任务核对该编号的公开文章。隔离夹具覆盖全链，真实登录后的控件和服务端保存状态待核对。 [原站点规则](https://github.com/ct-jaryn/jaryn-browser-agent/blob/d062bbeafb58609250ef8d6c083f1892ab9efadb/management/relay/lib/agent/site-packs.js#L722) · [掘金创作者中心](https://juejin.cn/creator/home)
