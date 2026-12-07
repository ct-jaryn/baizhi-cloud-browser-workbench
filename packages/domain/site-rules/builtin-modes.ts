// SPDX-License-Identifier: AGPL-3.0-only
// Source: ct-jaryn/jaryn-browser-agent @ d062bbeafb58609250ef8d6c083f1892ab9efadb
// management/relay/lib/agent/mode-plugins.js

import type { TaskModeDefinition } from './types.ts';

// 「即刻」也是常用副词（请即刻开始、即刻回复），只在带平台语境时识别：域名、「即刻 + App/动态/圈子…」
// 或「在/去/到/发即刻」且后面不是动作词。站点包 SITE_KINDS 共用同一规则，避免同站互斥误判。
export const JIKE_MATCH = /okjike|即刻\s*(?:app|动态|圈子|社区|平台|账号|上|里)|(?:在|去|到|往|发到?)即刻(?!\s*(?:开始|执行|处理|停止|回复|发布|发送|完成|启动|生效))/i;

export const BUILTIN_MODES: readonly TaskModeDefinition[] = [
  {
    id: "",
    label: "通用",
    hint: "任意网站的通用任务",
    usageNote: "不限定发布平台；如需按篇数控制发文，请选具体发文模式并核对该账号后台额度。",
  },
  {
    id: "douyin",
    label: "刷抖音",
    hint: "抖音推荐流刷视频+评论+点赞，含风控节奏与防错评",
    usageNote: "这是互动模式，不计算图文投稿篇数；操作频率以当前账号和页面提示为准。",
    // 任务文本自动识别：用户不选模式，命中关键词也按本模式生效（平台识别/经验归组兜底）
    match: /抖音|douyin|tiktok/i,
    platform: "抖音",
    group: "douyin",
    pack: "douyin",
    domain: "douyin.com",
    infiniteLoop: true, // 无限循环（token 预算制长跑）是该模式的专属能力
  },
  {
    id: "toutiao",
    label: "刷头条",
    // 名为「刷头条」，实际说明与站点包都是头条号图文发布，按发文模式处理只读任务。
    publishing: true,
    // hint 是模式下拉里给人和模型看的一句话口径；详细操作与复核见 TOUTIAO_PACK。
    hint: "头条号图文发布：标题+ProseMirror 短段落与原生小标题、按素材选封面、预览并发布→确认发布；发布前回读正文结构与标题，无确认层先查列表，正文不认 Markdown",
    usageNote: "一次任务只发一篇。历史实测有账号在 13 篇或 50 篇触顶，也有账号发到 29 篇仍未触顶；以当前账号后台为准。",
    // 刻意不收裸「头条」：正文扫描会把只是提到「头条」的通用经验误归组，宁漏不误
    match: /今日头条|头条号|toutiao/i,
    platform: "今日头条",
    group: "toutiao",
    pack: "toutiao",
    domain: "toutiao.com",
    infiniteLoop: false, // 站点规则未沉淀前不开放 token 预算制长跑，待业务拍板后改 true 即两端生效
  },
  {
    id: "weibo",
    label: "刷微博",
    hint: "微博首页发帖、热搜浏览；单次一条，核验认 toast/输入框清空",
    usageNote: "这是短帖模式，单次一条；不计入长文投稿篇数，账号频率限制以页面提示为准。",
    match: /微博|weibo/i,
    platform: "微博",
    group: "weibo",
    pack: "weibo",
    domain: "weibo.com",
    infiniteLoop: false,
  },
  {
    id: "x",
    label: "X / Twitter",
    hint: "X 账号模式：读取当前登录账号名称和 @用户名",
    usageNote: "支持登录账号识别。发帖仍须遵循本次任务授权；专用自动发文计划和正式回执驱动尚未接通。",
    match: /推特|推文|\btwitter\b|(?:^|[^A-Za-z0-9_.-])(?:www\.)?x\.com(?:[/?#\s]|$)|(?:在|到|用)\s*X(?:\s|上|发|账号|平台)|(?:^|[^A-Za-z0-9])X(?:账号|平台|发帖|发文)/i,
    platform: "X",
    group: "x",
    domain: "x.com",
    infiniteLoop: false,
  },
  {
    id: "medium",
    label: "发 Medium",
    publishing: true,
    hint: "Medium 新文章编辑器发文；标题/正文分段落写入，核验认 Draft saved / Published",
    usageNote: "一次任务只发一篇；历史实测为滚动 24 小时最多 2 篇，触顶后保留原草稿，按平台提示续发。",
    match: /medium\.com/i,
    platform: "Medium",
    group: "medium",
    pack: "medium",
    domain: "medium.com",
    infiniteLoop: false,
  },
  {
    id: "baijiahao",
    label: "发百家号",
    publishing: true,
    hint: "百家号图文发布：UEditor iframe 正文、封面必填（本地上传）、发布后认 URL+列表双重证据",
    usageNote: "一次任务只发一篇；历史实测某账号发到 23 篇后当日按钮禁用，不代表所有账号固定 23 篇。",
    // 刻意不收裸「百家」：正文扫描会把只是提到「百家号」的通用经验误归组，宁漏不误
    match: /百家号|baijiahao/i,
    platform: "百家号",
    group: "baijiahao",
    pack: "baijiahao",
    domain: "baijiahao.baidu.com",
    infiniteLoop: false, // 单次发文，不开放 token 预算制长跑
  },
  {
    id: "csdn",
    label: "发 CSDN",
    publishing: true,
    hint: "CSDN 博客 Markdown 编辑器发文：标题两态、CLedit/CodeMirror 文档模型一次写入并核验、可见标签与发布弹窗、一次性提交许可、成功页确认审核中",
    usageNote: "一次任务只发一篇；历史实测某账号当天可发 10 篇，具体看当前账号编辑器的剩余额度。",
    // 只认「csdn」（站点标识，不会误命中中文正文）；与站点包 SITE_KINDS 的同名 match 口径一致
    match: /csdn/i,
    platform: "CSDN",
    group: "csdn",
    pack: "csdn",
    domain: "csdn.net",
    infiniteLoop: false, // 单次发文，不开放 token 预算制长跑
  },
  {
    id: "juejin",
    label: "发掘金",
    publishing: true,
    // 掘金编辑器是 ByteMD + CodeMirror 5（不是 CSDN 的 CM6）：正文要用编辑器自身的 setValue 写入，
    // 发布设置是页面内嵌面板（分类必填、标签最多 3 个），提交按钮是弹层里的「确定并发布」。
    hint: "掘金发文：Markdown 编辑器（ByteMD+CodeMirror 5）、分类必填最多 3 个标签、提交认「确定并发布」、发布后草稿页仍可打开≠失败",
    usageNote: "一次任务只发一篇；目前无可靠的通用每日篇数，按当前账号的发布与风控提示执行。",
    // 与记忆门控/控制台平台表的掘金口径保持一致（/掘金|juejin/i）
    match: /掘金|juejin/i,
    platform: "掘金",
    group: "juejin",
    pack: "juejin",
    domain: "juejin.cn",
    infiniteLoop: false, // 单次发文，不开放 token 预算制长跑
  },
  {
    id: "dayu",
    label: "发大鱼号",
    publishing: true,
    // 大鱼号编辑器是 UEditor（#ue_editor / iframe #ueditor_0）：正文要用编辑器自身的 setContent 写入；
    // 与掘金/百家号最大的不同是**封面必填且必须有图**（没有「无封面」档），选图要注意别用竖图方图塞横版槽。
    hint: "大鱼号发文：UEditor 正文走 UE.getEditor().setContent()、分类/标签/信息来源必填、封面必填（单封面+本地图，横版图优先）、提交认「确定并发布」",
    usageNote: "一次任务只发一篇；历史实测某账号当天有 10 篇，创作页底栏会显示今日剩余；权益账号额度可能不同。",
    // 与记忆门控/控制台平台表的同名口径一致（/大鱼号|大鱼|dayu/i）；「大鱼」单独成词也认，避免只写「大鱼号」时漏识别
    match: /大鱼号|大鱼|dayu/i,
    platform: "大鱼号",
    group: "dayu",
    pack: "dayu",
    domain: "mp.dayu.com",
    infiniteLoop: false, // 单次发文，不开放 token 预算制长跑
  },
  {
    id: "bilibili",
    label: "发 B 站",
    publishing: true,
    // 哔哩哔哩图文/专栏投稿：编辑器在同源 iframe（york/read-editor）里，正文是 tiptap 富文本（不是 markdown，
    // 不能塞 ## / ** 语法）；工具栏是自定义元素需补 role 才采得到；封面上传的 file input 在 iframe 内，
    // 要搬到主文档才能注入；成功认弹层「你的专栏已提交成功」。
    hint: "B 站专栏投稿：创作中心→投稿→专栏投稿，正文是 iframe 里的富文本（别塞 markdown），封面走发布设置的自定义封面开关，成功认「你的专栏已提交成功」",
    usageNote: "一次任务只投一篇专栏；草稿箱说明 LV1–3 每天 1 篇、LV4–6 每天 5 篇，当前账号以后台提示为准。",
    // 「B站/b站」也认；不写单个「B」避免误命中英文単词
    match: /哔哩哔哩|bilibili|[Bb]\s*站/i,
    platform: "哔哩哔哩",
    group: "bilibili",
    pack: "bilibili",
    domain: "bilibili.com",
    infiniteLoop: false, // 单次投稿，不开放 token 预算制长跑
  },
  {
    id: "cnblogs",
    label: "发博客园",
    publishing: true,
    hint: "博客园随笔：后台列表取基线，编辑器 https://i.cnblogs.com/posts/edit 写 Markdown，只认「发布」；保存成功和公开链接不算回执",
    usageNote: "一次任务只发一篇随笔；没有已核实的通用每日篇数，按当前账号后台提示执行。",
    match: /博客园|cnblogs/i,
    platform: "博客园",
    group: "cnblogs",
    pack: "cnblogs",
    domain: "cnblogs.com",
    infiniteLoop: false,
  },
  {
    id: "xiaohongshu",
    label: "发小红书",
    publishing: true,
    hint: "小红书笔记（图文或视频）：创作服务平台发布页，先按任务确认走「上传图文」还是「上传视频」；标题约20字、正文约1000字、图文至少一张图、封面3:4或1:1、话题从页面话题入口选择并回读；视频用 upload_file 注入本机视频并等页面编码完成；回执只认作品管理列表新增",
    usageNote: "一次任务只发一篇笔记；图文与视频是两条不同发布流，任务要视频就必须走视频流，缺视频文件时如实说明并不改发图文。真实控件仍待实站验收，读不到就停。",
    match: /小红书|xiaohongshu|红书/i,
    platform: "小红书",
    group: "xiaohongshu",
    pack: "xiaohongshu",
    domain: "xiaohongshu.com",
    infiniteLoop: false, // 单次发文，不开放 token 预算制长跑
  },
  {
    id: "zhihu",
    label: "发知乎",
    publishing: true,
    hint: "知乎专栏长文：写作页 zhuanlan.zhihu.com/write、标题与富文本正文分开、话题必填、正文不认 Markdown；回执认专栏文章列表新增或 /p/<ID> 正式链接",
    usageNote: "一次任务只发一篇专栏文章；「想法」是短内容，不走本模式。真实控件仍待实站验收，读不到就停。",
    match: /知乎|zhihu/i,
    platform: "知乎",
    group: "zhihu",
    pack: "zhihu",
    domain: "zhihu.com",
    infiniteLoop: false,
  },
  {
    id: "jianshu",
    label: "发简书",
    publishing: true,
    hint: "简书：写作页 www.jianshu.com/writer、左目录右正文的 Markdown 布局、发布前须选文集；回执认 /p/<短ID> 或主页文章列表新增",
    usageNote: "一次任务只发一篇；保存草稿不算发表。真实控件仍待实站验收，读不到就停。",
    match: /简书|jianshu/i,
    platform: "简书",
    group: "jianshu",
    pack: "jianshu",
    domain: "jianshu.com",
    infiniteLoop: false,
  },
  {
    id: "maimai",
    label: "发脉脉",
    publishing: true,
    hint: "脉脉动态或专栏：按用户指定的内容类型和页面实际控件操作；遇登录或平台权限拦截即停止；以当前发布身份对应作品列表的新内容核验回执",
    usageNote: "一次任务只发一条内容；平台认证或权限拦截不可绕过。真实控件仍待实站验收，读不到就停。",
    match: /脉脉|maimai/i,
    platform: "脉脉",
    group: "maimai",
    pack: "maimai",
    domain: "maimai.cn",
    infiniteLoop: false,
  },
  {
    id: "jike",
    label: "发即刻",
    publishing: true,
    hint: "即刻短动态：Web 端 web.okjike.com 圈内发布，无长文专栏、无独立标题；回执认本人主页动态列表新增",
    usageNote: "一次任务只发一条动态。真实控件仍待实站验收。",
    match: JIKE_MATCH,
    platformKeyword: false, // 平台名「即刻」本身是副词，记忆归组不按平台名子串命中，只认 JIKE_MATCH
    platform: "即刻",
    group: "jike",
    pack: "jike",
    domain: "okjike.com",
    infiniteLoop: false,
  },
  {
    id: "devto",
    label: "发 dev.to",
    publishing: true,
    hint: "dev.to 英文技术社区：dev.to/new 标准 Markdown 编辑器、发布须至少一个 tag、界面全英文；Save draft 不算发表，回执认 /<用户名>/<slug>",
    usageNote: "一次任务只发一篇；tag 必填。真实控件仍待实站验收，读不到就停。",
    // 只认站名与域名，不收裸「dev」：会误命中 development/device 等英文单词
    match: /dev\.to|devto/i,
    platform: "dev.to",
    group: "devto",
    pack: "devto",
    domain: "dev.to",
    infiniteLoop: false,
  },
];

// 任务动作意图：站点名只说明在哪个站，不说明要不要发文。「从小红书采集 20 篇笔记」「统计 CSDN 上我的
// 文章阅读量」只读不写，不能按站名套用发文模式（发文经验分组、发文站点规则）。两个词表供测试与复用。
// 只读/采集意图词：
export const READ_ONLY_INTENT_WORDS = Object.freeze([
  "采集", "抓取", "爬取", "收集", "搜集", "提取", "获取", "统计", "整理", "汇总", "导出", "分析",
  "查看", "查询", "查找", "看看", "读取", "浏览", "搜索", "监控", "下载", "列出", "阅读量", "数据",
]);
// 发文意图词（含任务统计 PUBLISH_RE 里除名词「推文」外的说法）；数量词变体等见 PUBLISH_INTENT_RE。
// 漏判发文意图会让真发文任务丢掉发文规则（提交只点一次、结果未知禁止重发），比多判严重，宁宽勿窄。
export const PUBLISH_INTENT_WORDS = Object.freeze([
  "发布", "发表", "发帖", "发文", "发推", "投稿", "写稿", "发内容",
  "发到", "发在", "发至", "发往", "发去", "发上", "发出", "发一下", "发完",
  "发动态", "发笔记", "发微博", "发视频", "发图文", "发专栏", "发回答", "发想法",
  "同步到", "转载到", "搬运到", "分享到", "转发到", "上传到", "推送到", "贴到", "贴在", "提交到", "投到",
  "上传图文", "上传视频", "上传笔记", "上传作品", "保存草稿", "存草稿", "存为草稿",
]);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// 「开发、研发、出发、触发、启发…」里的「发」不是发文动词；「发布」「发表」等整词不受此限
// （「点开发布页」里的「发布」仍是发文）。
const FA = "(?<![开研出触引激启头沙])发";
const PUBLISH_VERB = /^发[布表帖文推]$/;
const COUNT = "\\s*(?:一|两|几|[0-9]+)?\\s*";
// 「数据结构」「数据库」是话题不是动作，不按「数据」算只读意图
export const READ_ONLY_INTENT_RE = new RegExp(READ_ONLY_INTENT_WORDS.map((w) => (w === "数据" ? "数据(?!结构|库)" : escapeRe(w))).join("|"), "i");
export const PUBLISH_INTENT_RE = new RegExp([
  ...PUBLISH_INTENT_WORDS.map((w) => (PUBLISH_VERB.test(w) ? escapeRe(w) : escapeRe(w).replace(/^发/, FA))),
  `${FA}了(?!什么|啥|哪|多少|几)`, // 「写成笔记，然后发了」；「他发了什么」是在问已有内容
  `${FA}${COUNT}(?:篇|条|则|个)`, // 发一篇、发篇、发条、发 3 篇、发个动态
  `(?:写|撰写|创作|编写|起草|新建|分享)${COUNT}(?:篇|条|则|个|份)`, // 写一篇、写个、写一份、新建一篇、分享一篇
  `出${COUNT}篇`, // 出一篇
  // 写作动作接内容体裁：「写成知乎文章」「写随笔」「写一份知乎专栏文章」
  "(?:写|撰写|创作|编写|起草)(?:成|作)?[^，。,.!！?？;；]{0,12}?(?:文章|笔记|帖子|回答|专栏|动态|博客|博文|长文|软文|随笔|图文|稿)",
  `${FA}\\s*(?:$|[，。,.!！?？;；、])`, // 「整理好去知乎发。」句末的「发」
  // 「发小红书」「发 CSDN」：「发」直接接发文站点名
  `${FA}\\s*(?:${BUILTIN_MODES.filter((p) => p.publishing).map((p) => p.match!.source).join("|")})`,
].join("|"), "i");
// 指向已有内容的说法不算发文意图：「统计我已发布文章的阅读量」「采集博主发布的笔记」仍是只读任务。
// 「确认已发布」「确保已发表」是事后核对，不是指向已有内容，只在后面接「的 / 内容体裁」时才按已有内容处理。
const PAST_PUBLISH_RE = /(?:已经?|曾经?)\s*(?:发布|发表|投稿|发)过?(?=\s*(?:的|文章|笔记|内容|帖子|视频|作品|动态|回答|博客|博文|专栏|微博|图文|稿件))|(?:发布|发表|投稿|发)过(?=\s*(?:的|文章|笔记|内容|帖子|视频|作品|动态|回答|博客|博文|专栏|微博|图文|稿件))|(?:我|自己|本人|博主|作者|他|她|用户)\s*(?:发布|发表|投稿)的|(?:发布|发表|投稿)的(?=\s*(?:笔记|文章|内容|帖子|视频|作品|动态|回答|博客|博文|专栏|微博|图文|稿件))/g;

// 只读/采集任务：有只读/采集意图且没有发文意图。两类都有（「发布数据统计」）或都没有（「小红书 护肤」）
// 都不算，保持按站名识别的旧行为——宁可沿用发文模式，也不把真发文任务漏判成通用任务。
export function isReadOnlyIntent(task: string) {
  const text = String(task || "");
  return READ_ONLY_INTENT_RE.test(text) && !PUBLISH_INTENT_RE.test(text.replace(PAST_PUBLISH_RE, " "));
}
