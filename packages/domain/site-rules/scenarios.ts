// SPDX-License-Identifier: AGPL-3.0-only
// Source: ct-jaryn/jaryn-browser-agent @ d062bbeafb58609250ef8d6c083f1892ab9efadb
// management/relay/plugins/{x,douyin-music}/pack.json

import type { SitePackDefinition, TaskModeDefinition } from './types.ts';

export const X_POST_MODE: TaskModeDefinition = {
  id: "x-post",
  label: "发推特",
  version: "2026-09-24",
  hint: "X/推特发帖：打开 x.com/compose/post，发帖框逐字符真实按键，发布认发帖按钮 data-testid=tweetButton，成功认时间线出现原文或编辑器清空",
  platform: "推特 / X",
  group: "x-post",
  domain: "x.com",
  notes: "2026-09-24：补齐推特发帖模式。insertText 在 X 发帖框无效，必须逐字符；合成点击不算提交。",
  taskExample: "打开 https://x.com/compose/post，发一条推文：今天把浏览器任务跑通了。发完核对时间线出现原文后再结束。",
  pack: "x-post",
  infiniteLoop: false,
  match: new RegExp("推特|twitter|(?:发|写|刷).{0,6}(?:推文|帖子)|\\bx\\.com\\b", 'i'),
};

export const X_POST_PACK: SitePackDefinition = {
  id: "x-post",
  version: "2026-09-24",
  domains: ["x.com","twitter.com"],
  prompt: `站点规则（X / 推特 x.com）：
15. 发帖只走官方 composer，禁止旁路：
    - 已登录直接打开 https://x.com/compose/post，或复用已有 x.com / twitter.com 标签后 navigate 过去。不要从首页盲找「发帖」图标反复 snapshot。
    - 未登录、要求验证码、账号锁定或页面停在登录墙：立刻 done(status=blocked)，说明需要用户在这个浏览器里登录或过人机验证。不要注册、不要试密码、不要反复刷新。
16. 发帖框用 query_elements 检查 [data-testid=tweetTextarea_0] 及其内层的 contenteditable，取当前唯一可编辑节点的 ref，或选用当前页面已确认的 field="帖子文本"。换页后重新 read_page 获取当前 ref。
17. 输入必须走真实按键（**必须执行**）：
    - 旧版实测需逐字符输入。对当前可编辑节点显式调用 type_text(charByChar=true)，以工具回读和发布按钮的实际状态核对登记。脚本合成输入会绕过浏览器工具校验。
    - 保留已正确写入的文本。写完用 query_elements 核对目标正文，建议不超过 280 字；超限先缩短。
    - 首发内容避免带外链。含链接更容易触发风控。
18. 发布与核验（**必须执行，缺一不算发出**）：
    - 发布按钮是 data-testid=tweetButton（文本「发帖」或 Post）。用 click 的 ref 或 selector="[data-testid=tweetButton]"。禁止 evaluate_js 合成点击，禁止用侧栏 tweetButtonInline 代替弹层按钮。
    - 按钮 disabled：先看是否未登录、正文为空、超字数或出现验证码。不要连点。
    - 成功判据（任一条即可，然后立刻 done）：只读核对显示编辑器已清空；或 read_page(light=true) 看到「你的帖子已发送」/ Your post was sent；或关闭 composer 后时间线顶部出现刚写的原文。
    - 只有按钮变色、只有焦点变化，不算已发布。不要为了补证据再发第二条。
19. done 被拒 unverified_complete：停止再写。已点过发布就用 light read_page 核对时间线或 toast；未登录或验证码用 done(status=blocked)；无法继续用 done(status=error)。不要换话题重发，不要反复点发帖。
20. 单次任务默认只发一条。任务没要求连发时，commitCount≥1 或 editorCleared 后禁止再 type_text 进发帖框。回复/引用必须是任务明确要求，否则不要点「回复」。
21. 浏览时间线用已知 URL（https://x.com/home），不要对信息流反复全量 read_page。只确认 toast / URL / 弹层时用 light=true。`,
  locators: {
    "composer": "[data-testid=tweetTextarea_0]",
    "post": "[data-testid=tweetButton]",
    "inlinePost": "[data-testid=tweetButtonInline]",
    "composeUrl": "https://x.com/compose/post",
    "home": "https://x.com/home"
  },
};

export const DOUYIN_MUSIC_MODE: TaskModeDefinition = {
  id: "douyin-music",
  label: "妙响音乐创作",
  version: "2026-09-24b",
  hint: "妙响（music.douyin.com）按词作曲：专业模式表单填歌词+风格→生成歌曲，每首出 2 版约 2~5 分钟，等一首完成再提交下一首",
  platform: "抖音妙响",
  group: "douyin-music",
  domain: "music.douyin.com",
  notes: "2026-09-24 连夜 10 首批量创作实战沉淀：专业模式入口、空编辑器占位文案、资产面板盘点、模型下拉遮挡等规则见站点包",
  taskExample: "操作浏览器设备 <deviceId>，完成 https://music.douyin.com/studio/create 经典音乐的创作，要求完成 10 首特别优质的，全程你来主导完成",
  pack: "douyin-music",
  infiniteLoop: false,
  match: new RegExp("妙响|音乐创作|音乐编辑器|写歌|生成歌曲|创作.{0,8}首.{0,4}歌|经典音乐", 'i'),
};

export const DOUYIN_MUSIC_PACK: SitePackDefinition = {
  id: "douyin-music",
  version: "2026-09-24",
  domains: ["music.douyin.com"],
  prompt: `站点规则（抖音妙响音乐创作台 music.douyin.com/studio/create）：
15. 页面默认落在「灵感创作」视图（只有灵感输入框+换灵感/优化提示词）；歌词+风格的完整表单在「专业模式」子视图——先 click text="专业模式" 再找表单。左侧导航「经典创作模式/音乐编辑器/资产/更多」是页面级导航：点「资产」或「音乐编辑器」会离开创作页，不要用它们回来。
16. 专业模式表单定位（一律以 read_page 的 data-testid 为准，勿背坐标）：
    - 歌词编辑器 [data-testid=lyric-editor]（Quill 富文本，支持【主歌一】/[verse]/[chorus] 等结构标注）
    - 风格描述 [data-testid=style-prompt-textarea]（普通 textarea，占位「输入你的创作灵感或歌曲风格…」，计数 x/1000）
    - 生成按钮 [data-testid=create-song-button]（文本「生成歌曲」，页面底部）
17. 空编辑器可读到约 87 字的占位和结构提示（「请输入歌词，也可按"/"添加歌词结构…前奏intro主歌verse…」）。用 query_elements 读取 [data-testid=lyric-editor] 的目标歌词片段，确认它确实包含本次填写内容，再检查提交条件。
18. 生成是异步任务：提交成功后正文出现「N/2首歌曲生成中」，每首生成 2 个版本，单首约 2～5 分钟；完成后新作品插入右侧「我的资产→歌曲」列表最前。上一首未完成时重复提交会堆积/排队——务必等一首完成（生成中指示消失 + 资产首卡变化）再提交下一首。
19. 资产盘点：我的资产列表是虚拟滚动，DOM 里只有可见窗口的卡片；卡片自带 data-title。点开卡片有「歌曲详情」面板（标题/时长/创建时间/灵感来源/歌词全文）——确认某首歌是否已存在，以创建时间为准，不要按标题猜（列表顺序不按创建时间排）。
20. 「模型选择」下拉的 semi-popover 悬浮层会盖住风格输入框（click 报 occluded）：先按 Escape 或点页面空白处关闭悬浮层再点输入框。历史经验里的哈希类名（.ViMal0 之类）随发版失效，只保留 data-testid 与结构定位。
21. 页签 SPA 状态损坏（表单反复找不到/页面只剩导航/重定向异常）时：立即 tabs_create 开新页签重来并关闭旧页签——坏页签是前端内存态问题，与账号无关，不要在旧页签上反复抢救。`,
  locators: {
    "lyricEditor": "[data-testid=lyric-editor]",
    "stylePrompt": "[data-testid=style-prompt-textarea]",
    "createButton": "[data-testid=create-song-button]",
    "proModeTab": {
      "mode": "text",
      "value": "专业模式"
    },
    "generateIndicator": {
      "mode": "regex",
      "value": "\\d/2首歌曲生成中"
    },
    "assetsPanel": {
      "mode": "text",
      "value": "我的资产"
    }
  },
};
