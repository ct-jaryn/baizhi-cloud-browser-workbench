// SPDX-License-Identifier: AGPL-3.0-only
// Source: ct-jaryn/jaryn-browser-agent @ d062bbeafb58609250ef8d6c083f1892ab9efadb
// management/relay/lib/agent/site-packs.js

// WEIBO_WRITING_PROMPT is from management/relay/lib/publishing/weibo-writing.js.
const WEIBO_WRITING_PROMPT = `微博写作要求：
- 本人主页和历史任务中的微博只用于排除已发选题、观点和表达套路，不是待仿写范文。“参考风格”只参考用户明确提供的语气，不照搬旧帖开头、段落顺序或结尾。
- 根据本次素材找一个具体、有信息或有趣的切入点，直接表达。不要默认写成“刷到热搜→想起自己的生活→给建议→号召行动”，也不要机械轮换几套固定模板；用户明确要求固定系列格式时遵循用户要求。
- 不编造账号主人的经历、身份、消费、身体感受、家人或未来安排。只有用户提供的真实素材才能写成个人经历；“模拟真人操作”只指浏览器操作，不授权虚构生活。
- 热搜标题仅是选题线索。涉及具体事实、数据、因果或建议时先读话题内相关来源；区分来源事实与个人判断，不把标题扩写成未经核实的结论。资料不足就缩小表达范围，必要事实无法确认时 blocked，不为凑字数编故事。
- “推广”没有明确对象或卖点时，不擅自添加营销内容或行动号召；不要求每篇都以“想试的”“今天先”“比……更……”收尾。趣味来自素材和观察，不靠空泛抒情、说教或强行上价值。
- 输入前检查：是否有真实内容，是否捏造了个人细节，是否与最近微博的开头、收尾和表达结构雷同。发现雷同先改写，不能只替换热搜名或近义词。收到 writing_quality 时按具体原因完整改稿；改稿次数用尽则停止，禁止重开任务绕过。`;

export const DOUYIN_PACK = {
  id: "douyin",
  version: "2026-11-18",
  domains: ["douyin.com", "iesdouyin.com", "tiktok.com"],
  prompt: `站点规则（抖音 / TikTok）：
15. 视频流/信息流页面（抖音等，feed 用容器 transform 定位）操作要点：
    - 判断"是否已切到下一个视频"：用 query_elements 核对当前 video/播放器容器的 rect.y 是否
      贴近视口顶部（≈0）。这种切换的页面 scrollY 恒为 0、滚动条不变。
    - 若发现两个视频同时在视口内（当前视频 top 明显 <0、下一个视频顶部已露出）＝卡在半切换/评论
      视图：不要连续按 ArrowDown/滚轮硬推（越推越乱）。用 query_elements 定位播放器自带"下一个"按钮
      （如 xgplayer-playswitch-next），再以返回的 ref 点击完成对齐，或重置视图后继续。
16. 抖音"评论后视图卡死"的恢复（**必须执行，别犹豫**）：聚焦评论框后，抖音会把 feed 位移成卡死视图
    （当前视频不在视口顶部、下一视频露出、画面像堆叠卡死）。该视图**没有关闭按钮**，按 Escape、
    点视频区域、滚动面板都退不出——**唯一可靠恢复方式是 query_elements 定位左侧"推荐"tab，再用当前 ref 点击**，
    点击后 feed 立即回到干净状态（当前视频贴近视口顶部）。不要依赖坐标。
    发过评论要核对时（见规则 23），先按 [系统] 提示里给出的该视频地址 navigate 刷新核对，核对完再 query_elements 获取"推荐"ref 并返回推荐流。
    - 发布评论后，**立即用当前 ref 点击"推荐"tab 重置视图**。不要尝试找关闭按钮、按 Escape、滚动面板、点视频
      区域或犹豫刷新——这些都没用，只会白耗步骤。
    - 重置后推荐流会刷新（视频列表变化、位置重置），重新 read_page 确认当前视频与评论入口，再继续
      下一个视频的观看与评论。
    - 每次评论后都重置（宁可慢），保持画面不卡死；若发现当前视频 top 明显 <0（< -300），也要 query_elements
      获取"推荐"的当前 ref 并点击重置，不要用 ArrowDown/滚轮硬推。
17. 抖音"打开评论面板"的定位技巧（别反复翻 DOM 找评论按钮）：
    - 评论按钮是 data-e2e="feed-comment-icon" 的 div（文本=评论数）；先用 query_elements 按
      data-e2e 查询可见目标，再用返回的当前元素 ref 点击打开评论面板。同栏其余按钮：点赞=video-player-digg、
      收藏=video-player-collect、分享=video-player-share。点开后输入框出现"留下你的精彩评论吧"占位符。
    - 竖排互动栏在视频右侧（宽屏约 x≈2300、窄屏约 x≈1200，随视口变化，**以 read_page 的
      data-e2e 名称为准，不要依赖坐标**）；若 read_page 里没看到 feed-comment-icon，说明当前视频
      是窄屏/带货卡片布局，评论入口改在播放器下方的一排按钮里，用 query_elements 获取按钮 ref 后再点。
    - 若点了评论按钮但面板没打开：先检查是否有**全屏遮罩**（如"消息面板"弹层，z-index 很高、盖住
      整页、点击无效），先关闭遮罩（点其右上关闭按钮或遮罩外背景）再点评论。
    - 评论「发送」按钮可能是无 data-e2e 的纯 div；只使用 read_page 当前返回、带明确发送语义的元素 ref。
      没有可识别 ref 时停止并报告控件未识别，不用 text/selector 或哈希类名代替。
18. 抖音"评论错视频"的防错（必须执行）：评论面板**不会跟随视频切换**——换到下一个视频后，面板
    里还显示着**上一个视频**的评论。对着这种旧面板写评论，就会"在当前视频上发上一个视频的评论"。
    - 每个视频评论前，先**重新打开当前视频的评论面板**（不要复用换视频前遗留的面板），并确认面板
      顶部/内容对应**当前视频**（面板里的作者名/标题/评论主题与当前播放视频一致）再输入。
    - 若面板显示的是上一个视频（作者/标题对不上当前播放的视频），说明面板已过期：先点左侧"推荐"tab
      重置（面板会随之关闭），再打开当前视频的评论面板。
    - 每次评论前核对面板作者名 ≈ 当前视频作者名，不一致就重新打开——宁可多一步，也不要发错视频。
19. 抖音风控熔断（**必须执行，这是任务收敛条件**）：连续 2 条评论出现「发布评论失败」toast——
    无论更换评论内容、更换视频、改用回车/换点击方式、等待冷却都无法恢复——＝账号触发当日评论
    风控。此时**立即用 done 结束任务**，总结「已完成 N 个视频的评论/点赞，第 N+1 个起触发风控」。
    不要换方法重试、不要等待、不要刷别的视频试探：当日不可恢复，继续只会空转到被步数看门狗强停。
20. 发送/发布按钮定位只使用最近一次 read_page 返回、带稳定可识别发送语义的当前元素 ref。哈希类名和
    「最后一个无文本 span」都不能单独作为发送依据；系统无法确认目标时会在派发前拦截。不要用
    evaluate_js 算坐标硬点或用无 ref 的 text/selector 绕过检查。可用控件不明确时停止并报告目标未识别。
21. 页签 SPA 状态损坏的识别与处置（2026-09-24 实战：一个页签坏掉被误判成账号风控，空耗 3 小时）：
    - 坏页签信号（满足其一即视为页签坏，不要继续抢救）：①feed 不动且「推荐」重置、playswitch-next、
      ArrowDown 全部无效；②navigate 到 ?recommend=1 被重定向到 /jingxuan；③视频详情页/主页只剩
      导航和页脚、正文空心（innerText 很短、无 video-desc）；④直链 /video/<id> 报「视频不存在」。
    - 处置：立即 tabs_create 开新页签直接打开推荐流 URL，确认 feed 出来后关闭旧页签，在新页签继续
      任务。坏页签是 SPA 内存态损坏，与账号无关——刷新、重置、重试按钮都救不回来，换页签是唯一解。
    - 用户人工在同一浏览器里能正常刷 = 页签坏的铁证，立即换新页签。
22. 不要触碰播放器控制栏与任何设置开关（弹幕、清晰度、倍速、循环、全屏等）——自动化误触会打扰
    用户观看（2026-09-24 用户实测被打开实时弹幕）。只操作：评论区、视频切换、「推荐」tab。
23. 抖音评论是**乐观回显**，「发送后输入框清空」不等于评论已发出（**必须执行，2026-11-03 实测**）：
    点发送后前端会立刻清空输入框、把评论插进列表、评论数 +1，但服务端可能已静默丢弃——刷新后
    评论消失、评论数还原（实测 6 次发送 0 条落库，comment/publish 每次都 HTTP 200、响应体 ~1.8KB，
    内容与作者均无关，属账号级评论软拒绝）。因此 after.editorCleared / commitVerified 在此站
    **不能证明评论已落库**，系统也不会再把它当成提交成功证据。
    - 发送前先打开当前视频的独立详情页（如 https://www.douyin.com/video/<id>），用 read_page 读取已加载的评论区。
      当前列表已有相同正文或未加载时不发送。用 replace 方式填写完整正文并核对输入，再点击当前发送按钮 ref。
      发完用 navigate 重新打开同一详情页，
      确认 read_page 返回了新的 documentId，再读取评论区。只有详情页 URL 明确标识视频且评论列表唯一、已加载时
      才能确认存在或缺失；推荐流 videoId、modal 参数或 DOM 标记只能帮助定位，不能证明分离的评论面板属于该视频。
      点「推荐」重置或复用同一地址但没有新文档编号都不能作为整页刷新证据。系统不会代替你编造详情页地址；
      找不到同视频详情页时保持待核，不要拿其他视频作证。
    - 系统只读取唯一可见的评论区容器，最多读取 50 条评论，每行最多 2400 个字符。评论区未加载、同视频身份不明、存在多个评论容器，
      或正文只能在带作者等上下文的行文字里模糊匹配时，都会保留待核状态。核对范围仅为已观察的评论窗口。
      Enter、空格键或输入工具的 submit 不能代替发送按钮。
      新文档中同视频评论区已加载且未读回正文时，系统会记一次失败并禁止重发相同正文。输入和按钮需使用当前
      read_page 中的元素引用；系统会在派发前阻止已确认、待核、已核验未读回的相同正文，以及未登记或未跟踪输入正文的发送按钮。
    - 若同视频已加载评论区中未读回本次正文，不要换内容、换视频或换发送方式重试；如实报告本次评论未获核验，
      不据此推断账号权限状态。刷新后读回正文时可在 summary 中说明已由系统确认。`,
  locators: {
    comment: 'div[data-e2e="feed-comment-icon"]',
    like: 'div[data-e2e="video-player-digg"]',
    collect: 'div[data-e2e="video-player-collect"]',
    share: 'div[data-e2e="video-player-share"]',
    recommendTab: { text: "推荐", x: 84, y: 121 },
    send: { text: "发送" },
    commentPlaceholder: "留下你的精彩评论吧",
  },
};

// 头条号图文发布（2026-09-04 三次实跑沉淀）：标题 textarea / ProseMirror 正文 / 字节单选封面 /
// 预览确认两步提交。不照抄抖音 feed 规则。version 随规则沉淀递增。
export const TOUTIAO_PACK = {
  id: "toutiao",
  version: "2026-09-24.2-web.1",
  domains: ["toutiao.com"],
  prompt: `站点规则（今日头条 / 头条号）：
【云端图文流程】
- 先按任务定稿。新建图文走 /profile_v4/graphic/publish。编辑器可能恢复旧草稿，先读取当前标题和正文，
  核实对应本次原稿后再替换，已有正文时不要直接追加。
- 用 type_text(selector='textarea[placeholder*="请输入文章标题"]', mode="replace") 写完整标题，
  用 fill_editor(selector=".ProseMirror", method="insert_text", mode="replace") 写完整纯文本正文。
  小标题可用「一、」「二、」独立成行，段落之间换行。写入后核对标题、正文与封面状态。
- 在内置模型中，run_plan 可串联已确认的草稿动作，例如先填标题再填正文。计划中的每一步沿用普通工具权限；
  根据回执区分已执行、失败、未执行的步骤。写入回执不明时先只读核对当前草稿，再决定是否修正。
- 内容与发布的受控原稿仅支持无封面、无附件的纯文本。准备任务在绑定账号的云浏览器填稿后，
  人工接管核对作者、稿件及封面设置。部分账号的「预览并发布」可能直接提交；只有明确核实站点提供独立确认步骤且获得授权后，
  才由人工打开确认层并交还原会话。随后回到原草稿确认授权提交当前版本。
- 「预览并发布」「确认发布」和旧稿的提交不得放入组合工具。通用浏览器工具用于明确获准的草稿准备与只读核对；
  受控原稿的提交必须使用原稿工作台授权。点击效果、确认层出现、页面跳转只是页面观察，提交结果按第 18 条核实。
15. 发文只走头条号图文编辑器，禁止旁路：
    - 打开 https://mp.toutiao.com/profile_v4/graphic/publish，或复用已有头条号标签（作品管理/首页都算同站）再点左侧「文章」，最终必须落在 /profile_v4/graphic/publish。不要去 www.toutiao.com 信息流里找发文入口。
    - 标题是独立 textarea，placeholder 通常包含「请输入文章标题」，限 2～30 字。用读回的 ref 或上面的 CSS 定位。
      写完后可见占位会消失，但属性还在；value 已是目标标题即成功。
    - 正文是 .ProseMirror / .syl-editor 富文本，占位「请输入正文」，用当前页的选择器或 ref 定位，按第 41、46 条核对结构。
    - 禁止 evaluate_js 改 innerHTML / 禁止 dispatchEvent 合成输入 / 禁止沿 React fiber 探测：合成 DOM 编辑器不认，fiber 探测会 cdp_error「Object reference chain is too long」。
16. 封面与文内插图看本轮有没有 [资源库配图]，有图用图、没图走无封面：
    - 没有 [资源库配图]：必须选「无封面」。同组可见文本：单图 / 三图 / 无封面。只 click text="无封面"，点文字本身。不要带 selector="label.byte-radio" 或 :has(...) 却不配 text——组选择器会命中第一项「单图」。不要为凑图去搜网图或打开系统文件选择器。
    - 仅在授权的常规草稿任务使用 [资源库配图]。封面图和文内图是两条入口；先核对当前页面和素材，再 upload_file。
      【封面图】落在发布设置里的「展示封面」（单图/三图/无封面），不进正文。
      怎么认：控件在标题/正文下方的发布区，文案是「展示封面」「优质的封面有利于推荐」。弹层常在右侧，带「本地上传 / 扫码上传」，这是封面素材库，不是创作助手，也不是正文插图。
      三态：① 封面位已有缩略图 → 封面完成。② 已出现「本地上传 / 扫码上传」→ 保留当前封面素材层，
      用 query_elements(visibleOnly=false) 查层内的 input[type=file]，按当前 ref 调 upload_file，files 只填第 1 张授权素材的 UUID（封面/主图）。
      ③ 还没有弹层 → 先 click「单图」，再点单图附近的虚线加号/上传区，等弹层出现后按上述方式上传。
      定位命中 #masterRoot 或超大容器时，改在当前封面区按明确文字和结构查具体控件。
      【文内图】插进 .ProseMirror / .syl-editor 正文，不是封面。
      怎么认：入口在编辑器工具栏（「图片」/「插入图片」一类），点开后光标所在段落会出现图。不要点「展示封面」，也不要复用已经打开的封面「本地上传」弹层——那会把文内图传到封面上。
      第 2 张及以后走文内；只有 1 张且正文超过两三短段时，同一路径再插文内一处。先把光标点到导语后或小节之间，
      再点工具栏插图入口。新控件出现后按当前 frame 和隐藏 input[type=file] 的 ref 调 upload_file。看不到文内入口时只保封面。
      未开启 multiple 时一次只传一张。每次上传后核对封面位缩略图或正文图片。收到失败回执时先核对图片是否已经落位；
      只有确认未成功才用原弹层的新 ref 修复。禁止用脚本塞 <img> 或打开系统文件选择器。
    - 封面单选易被创作助手或底栏挡住。先读遮挡内容，确认并关闭实际挡住目标的遮罩，再用新 ref 操作。
      带「本地上传 / 扫码上传」的封面素材层可能正是上传入口。
    - 封面选中以对应 input 的 states.checked 为准，不能凭外观或 value 推断。
17. 受控提交：
    - 在内容与发布按上述人工步骤确认原会话，保留准确的「确认发布」层，仅从原草稿确认授权一次提交。
    - 核对弹层可用 query_elements({tabId, text:"确认发布", visibleOnly:true}) 或 wait_for({tabId, text:"确认发布"})。
      观察弹层后停止通用操作，保留原会话供工作台提交。禁止使用组合工具、脚本或快捷键绕开确认授权。
18. 提交证据：
    - 在原账号的作品管理列表 https://mp.toutiao.com/profile_v4/graphic/articles 核对此次新增的同稿记录和状态。
      有提交前列表时与原基线比对，核对标题及可取得的文章 ID。若没有唯一新记录、只有重名旧稿或状态不确定，报告待核对。
    - 「审核中」可报告为平台已受理、等待审核；作品状态确认「已发布」后才报告已发布。页面跳转、编辑器清空、确认层出现或点击 verified 均不能单独作提交证据。
    - 核对完毕回报原稿结果，避免改稿或重发。公开页按任务需求核验（第 43、46 条）。
19. 核验不要点错筛选（**必须执行**）：
    - 作品管理顶部「全部 / 已发布 / 审核中 / 未通过」是列表筛选，不是文章状态详情。不要为了「看审核」去点「审核中」——筛空了会误以为没发出去。
    - 若已误点「审核中」，改点「全部」，或 navigate 回 https://mp.toutiao.com/profile_v4/graphic/articles。不要跳到总作品管理 /profile_v4/management。
    - 登录墙/人机验证出现则 done 说明被挡，不要硬过。
20. 单次任务默认只发一篇。未拿到第 18 条证据前禁止声称已发布；拿到证据后禁止再 type_text 进编辑器。
21. 发文额度以当前账号的页面提示为准：
    - 命中信号是编辑器里的常驻文本「今日发文已达 50 篇上限，可保存草稿后明日发布」（位置在编辑器顶部、靠近
      「共 N 字」），**不是 toast、不是弹窗**。表现为：标题能写、正文能写、点「预览并发布」后「确认发布」不出现——
      很容易被误判成「按钮失灵」或「页面卡死」，从而反复重点，白耗步数。
    - 一旦看到该文本：**立即停止发布**。不要再点「预览并发布」/「确认发布」、不要重开编辑器、不要换一篇试
      （上限按账号算，换稿一样被拦）。保留剩余草稿，报告账号、页面提示及已核对的发文记录。
    - **上限不是恒定 50，且不随账号年龄单调**（2026-09-22 同日两例对照）：创作第 694 天的老号发到 50 篇
      才撞上限；创作第 5 天的号**只发到 13 篇**就命中「上限」；而创作第 2 天的号当天**发到 29 篇仍未撞**。
      说明上限与账号的权益/信用/历史表现相关，年龄不是可靠指标（"新号一定低"是错的）。
    - 因此**不要预设某个号今天能发多少**：既不因"它是老号"就按 50 排满，也不因"它是新号"就提前收工；
      以页面实际提示为准，并遵守本次任务授权的发布范围。
22. 账号信息横幅**不是**发文闸门（**必须执行，2026-09-20 实跑澄清**）：
    - 新号页面常驻「请完善账号信息，解锁发布文章、视频等权益功能」+「立即完善」，点进去是实名/身份类型选择页。
      这条横幅**不影响发文**：实测开通第 3 天的号在该横幅下连发 41 篇全部成功。
    - 因此**禁止**把这条横幅当作「发不了」的证据而停手或改口说需要实名。判定能不能发，只看第 24 条的
      提交证据与第 26 条的限流识别，不看横幅。
    - 同理，创作权益页的「发布 1 篇作品，解锁作者等级」是成长引导，不是权限限制。
23. 空标题 = 静默无效，发布前必须读回标题（**必须执行**）：
    - 标题为空时点「预览并发布」**什么都不会发生**：没有 toast、没有报错、确认层不出现，页面顶部只有
      「还需输入 2 个字」这类轻提示。正文写得再长也不顶用——标题是发布的前置校验项。
    - 所以点「预览并发布」之前必须回读标题 textarea（placeholder 含「文章标题」）的 value 长度 > 0；
      正文长度（「共 N 字」）正常**不代表**标题正常。
    - 「确认层不出现」时先查标题，再按第 24 条核对作品列表，查第 21、26 条所述额度与封面提示。
24. 「确认层不出现」先核对原稿结果：
    - 出现「确认发布」不弹时，**先去 https://mp.toutiao.com/profile_v4/graphic/articles 按标题查一遍**
      （草稿箱 /profile_v4/manage/draft 也查一次），确认这篇到底发出去没有。
    - 实测反复出现假失败：脚本报 error: timed out 或「确认发布未出现」，文章其实已经发布
      （2026-09-20 两篇都是这样）。**不查列表就重试 = 重复发布**。
    - 「预览并发布」在部分账号可能直接提交。URL 跳回 /graphic/articles 时，仍须按第 18 条用新增作品记录核对结果。
25. 提交超时或回执不明：
    - 保留原任务。按第 18 条做只读核验，优先使用草稿页原提交记录的核验入口。核验未证实前，禁止再次派发提交动作。
26. 「预览并发布」点了没反应时，先查封面（**必须执行，2026-09-20 用 DOM 变更监听定位**）：
    - 真凶通常是**封面没真正选中**：页面上「无封面」看着像选中了，但应用状态里三个封面 radio 全是未选中，
      点「预览并发布」就会被**静默拒绝**——应用只在封面区塞一行小红字「请完成封面图设置」
      （class 为 err-tip-cover），没有 toast、没有上限文案、按钮也不禁用，极易被误判成"限流"或"页面卡死"。
    - 所以选封面必须**回读状态**，不能只看点击返回：点 label.byte-radio（文本「无封面」）后，
      用 query_elements 查对应 input[type=radio] 的 states.checked。明确没有选中时，在草稿准备阶段修正并读回。
    - 预览后没有确认层时，核对 .err-tip-cover 的文案、编辑器字数（「共 N 字」）和标题 value。
      发布可能已派发时，进入第 24 条的只读核验。
    - 静默拒绝时用 query_elements(selector=".err-tip-cover") 读封面区域提示；用 read_page(light=true)
      查 URL 和提示、用 query_elements 确认预览层。已派发的提交结果未知时按第 24 条查列表。
27. 严禁并发驱动同一页签（**必须执行**）：
    - 两个发布进程同时操作同一个编辑器会互相踩：实测造成一篇误报失败、另一篇写到一半被中断。
    - 多账号/多批次必须串行；不同设备各自一个受控页签。脚本侧用文件锁（fcntl.flock）保证同一时刻只有一个发布进程。
    - 批处理运行期间，**核对/巡检也不要去动同一个页签**：实测在跑批时对同一页签 navigate 去查列表，
      会把正在启动的下一篇打断（表现为批量进程无报错直接退出，日志停在「0 nav」）。要看进度就读发布日志，
      或等一批跑完再核对。
28. 正文格式：头条编辑器不认 Markdown（**必须执行，2026-09-20 读者侧实测**）：
    - .ProseMirror 是富文本编辑器，写入纯 Markdown 文本会**原样显示**：读者看到的是
      「## 一、先承认一件事」「**写下来**」这种带符号的句子（已在公开文章页确认）。
    - 写入前必须把 Markdown 转成编辑器认识的形式：行首 #/## 去掉（小标题直接写「一、」或改用编辑器的小标题格式）、
      去掉 **（需加粗就选中后点工具栏加粗）、列表符号换成「· 」或用编辑器列表、Markdown 链接改成纯文本。
    - 发布后的公开页抽查**默认不在发布 run 内做**（2026-09-24 降级：提交后核验降级，单篇约省 30% 预算）：
      格式事故靠发布前质量闸门（第 34 条）拦下；只有处理格式事故（第 35 条）或服务端/人工明确要求复核时，
      才打开公开文章页（www.toutiao.com/article/<id>/）确认正文里没有残留 ##、**。
      读到残留就是格式事故，不要当作已交付。
29. 「立即发布」入口不是文章编辑器：创作权益页的「立即发布」会跳到
    /profile_v4/weitoutiao/publish（微头条编辑器）。文章只走 /profile_v4/graphic/publish，别在那里找「预览并发布」。
30. 多账号巡检口径（**必须执行**）：同一台机器/多个受控设备上可能有多个头条号。核对「今天发了几篇」时
    **必须按账号分开统计**（账号名在后台左上角，如「每天一杯咖」「开朗书签k45sSKN」），
    不要把 A 号的篇数算到 B 号头上，也不要用 A 号能发来推断 B 号能发。
31. 撤回「按 IP/设备维度当日总量上限」的判断（**2026-09-20 纠错**）：
    - 曾观察到同机三个头条号集体静默拒绝，据此怀疑平台对同 IP/设备另设总量闸门；
      后续定位到真因是第 26 条的**封面未设置**——与账号、IP、额度都无关。同日修好封面选择后连续发文正常。
    - 教训（写在这里防复发）：多个账号"同时"出现同一现象，先怀疑**同一段自动化代码的同一个缺陷**，
      再考虑平台侧策略；不要用"多账号同时中招"去反推平台规则。
32. 后台操作以页面回执为准：
    - 旧扩展实测曾在窗口最小化时出现点击返回成功而页面无变化。云会话中按实际可见目标操作，
      需要时用 click.expect 等待具体条件，并用 read_page(light=true) 或 query_elements 核对封面提示和预览层。
    - 遇到已派发但回执不明时，保持当前任务页签并先核对原结果。
33. 平台「低质」判定的官方口径与发文纪律（**必须执行，2026-09-20 依据头条《低质账号专项治理公告》**）：
    - 公告点名的两类处置对象：①**持续发布低质量、盘点汇编的内容**——官方定义是「将已有的信息、观点、
      段子简单罗列拼凑，缺乏独立观点或有效信息」；②**持续发布标题夸张、诱导点击的内容**。平台同时
      对「利用 AI 编造虚假谣言」从严处置（单月封禁 5275 个账号、禁言 7481 个、信用分扣分 1238 个）。
      头条号会被封号扣分，不是发出去就完事，批量发文尤其要守规矩。
    - 平台鼓励的方向：基于真实生活经历创作，有个人视角、有情感共鸣；内容有据可考，不歪曲不编造。
    - 落到我们的批量发文上就是三条纪律：**同一账号不要用同一模板连续灌稿**（多篇结构、段落、句式高度
      雷同＝盘点汇编特征，会被判低质）；**每篇要有具体场景、具体做法、自己的判断**（不能只有泛泛的
      清单式罗列）；**标题与实际内容相符**，不用夸张、悬念、诱导词。
    - 另有一条批量纪律（2026-09-20 实测踩到）：**不要把推广段落写进每一篇**——一批 50 篇里 49 篇都带同一段
      产品介绍，整体看上去就是广告批量铺开。按"每篇只植入一个角度、且不必每篇都植入"来分配。
34. 发文前质量闸门（**必须执行**）：发布前先跑质量检查，硬性问题直接拦下，改写重跑，不要绕过：
    标题 2～30 字且无夸张诱导词、正文无 Markdown 残留（井号标题／星号加粗／短横线列表）、
    正文长度达标（当前下限 500 字）、与同批已发稿的**相似度不超阈值**（当前 0.30，四元组 Jaccard，
    防模板化批量）。闸门输出（第几篇、命中哪条、相似度多少）要如实汇报，
    **不要把「被闸门拦下」说成「平台不让发」**。
35. 修改已发稿以修正格式事故（**必须执行，2026-09-21 实测走通**）：
    - 已在公开页带 Markdown 残留的旧稿，走「作品列表 → 该篇卡片 → .article-action-list 里的『修改』」：
      它会**新开一个标签页**（形如 graphic/publish?from=edit&pgc_id=文章ID，受控状态随新页签继承），
      标题与正文自动带出（正文里能直接看到 ## / ** 残留）。
    - 编辑页的提交按钮是**『发布』**（没有『预览并发布』），点击后会弹确认层（见第 36 条）。
    - 直接拼 item_id 参数打开编辑器**不带内容**（实测空白 0 字），必须走『修改』入口。
36. 编辑页发布弹层的『确定』：
    - 弹层文案：该文章选择了"不投放广告"，将不会产生广告收益。取消 / 确定。
    - 用 query_elements 在实际弹层内核对文案和可见的『确定』。旧稿修改发布也需当前授权，受控流程不支持时报告卡点。
    - 按第 18 条核对提交记录；如需复核格式修复，打开对应公开文章页核对残留是否清除。
37. 「声明首发」必须为未勾选（**必须执行，2026-09-22 三轮实测定稿**）：
    - 平台行为：编辑器刚打开时未勾选；正文写入后**可能**自动勾上（时机不定）→ 永远以"提交前回读"为准。
    - **三种状态必须分开判，别把"取不到"当成"取到了坏值"**（实测把"控件不存在"当失败，误拦了 34 篇）：
      A. 控件在且**未勾选** → 放行；
      B. 控件在且**已勾选** → 点 input[type=checkbox] 本身取消（**点 label 是切换语义，会把未勾选的勾上**），
         回读确认；连续三次改不掉才判失败、**不发这一篇**；
      C. 控件**不存在**（连发到一定篇数后 .exclusive-checkbox-wraper 会整块消失，8 次轮询 + 滚动都没有）
         → **放行**：该状态下平台不提供首发声明，不存在违规风险。
    - 口径是「原创且 72 小时仅在头条发布」；同批稿常同时投大鱼 / CSDN / B 站，勾上即违规。实测某号常驻
      「近30天你已违规声明 45 次…」警告。
    - 发布后仍要复核：按第 18 条核验列表时若该行出现「首发」标记 → **立即停批**排查（提交前看不到的自动勾选，
      一定会在列表标记上留痕）。
38. 批量发文前的去重必须按「实际发布标题」匹配（**必须执行，2026-09-22 实测重复发过 1 篇**）：
    - 稿件池里 aN.txt 的**正文首行**往往就是旧标题，但真正发到平台的是 titles.txt 第 N 行。
      若只拿正文首行去和后台列表比对，**凡是改过标题的篇都会被判成"没发过"**，从而重复发布
      （实测：改标题后重跑，同一篇在后台出现 2 条「已发布」）。
    - 正确做法：匹配候选 = [titles.txt 第 N 行] + [正文首行]，**任一命中即算已发**；
      比对用前 14 字包含 + 前 8 字前缀兜底（平台列表会截断长标题）。
    - 另注意平台列表页刷新有延迟：刚发出的篇可能几分钟内不在第 1 页，**precheck 之后立刻重跑发布
      等于把"延迟"当"未发"**；对刚发完的批次，隔一会儿再预检，或先确认列表已出现该标题。
39. 删掉重复发布的多余那条（**2026-09-22 实测走通**）：
    - 入口：作品管理列表 → 目标卡片 → 卡片右侧「更多」（跳出来的浮层是 .byte-popover-inner-content，
      里面的 UL.list 有：加入合集 / 置顶 / 分享 / 设为仅我可见 / **删除作品**）。
    - 点「删除作品」→ 弹层「确定删除此内容？内容删除后将无法恢复，请慎重考虑 / 取消 确定」。
    - 仅在任务明确授权删除时，用 query_elements 在当前删除弹层核对文案和可见操作目标。确认后按下条核实原记录是否消失。
    - **删前删后都要核实**：列表按发布时间到分钟排序，同一标题可能只差 2 分钟（实测两条分别是 18:01 / 18:03），
      必须按「标题 + 时间」双条件定位要删的那条，删完再翻页数一遍，确认该标题只剩 1 条，别删错先发的那条。
40. 到量的表现**不唯一**，别把"标题写不进去"当成脚本 bug（**2026-09-22 实测**）：
    - 同一账号同一时段实测出现两种到量表现：①**连续多篇「确认发布未出现」**（点预览/确认后无反应）；
      ②**连续多篇「标题未写入」**（标题框回读为空、正文也写不进）——后者极易被误判为页面故障或选择器失效。
    - 判据：**先看当天该账号已发篇数与是否有过静默拒绝**。若今天已接近该号上限、且此前出现过「确认发布未出现」
      或「上限」文案，那么随后成片的「标题未写入」**同样是到量**，应当**停批等次日 0 点**，
      不要换选择器、不要重载页面、不要换稿重试（额度按账号算，换什么都一样）。
    - 反面教训：本日某号在上一阶段已连续 39 次静默拒绝后，后一阶段 50 篇里 49 篇报「标题未写入」，
      若当时按"脚本坏了"处理，会白改代码并继续空转。
41. 正文定位必须用选择器，不能用 placeholder（**必须执行，2026-09-23 实机走通**）：
    - field="请输入正文" / text="请输入正文" 会报 **not_found**：正文占位不是可编辑元素的
      placeholder/aria-label，而是编辑器内部的一个 widget 节点（.syl-placeholder.ProseMirror-widget），
      field 用于按 label 或 placeholder 定位，标题和正文需分别确认目标。
      正确写法：**selector=".ProseMirror"**（实测一次命中，contenteditable=true）。
    - 用 fill_editor(selector=".ProseMirror", mode="replace", method="insert_text") 写入完整纯文本，保留换行。
      写完用编辑器底部的「共 N 字」和 .ProseMirror 的段落边界、顺序及尾字核对完整性。
    - **type_text 报 verify_failed 不等于没写进去**（本轮实测的假失败）：首段写入后工具报
      「输入值不一致（期望 "请输入正文 做自动化，最容易踩的坑…"）」，因为读回时期望值里被拼进了
      占位符文本「请输入正文」，而实际值只有正文。此时**内容已经落进编辑器**（真实字数已增加、
      占位符消失）。处置：**不要重写**（重写会把同一段写第二遍），改按真实字数与末尾文本核对。
    - 长文滚动后，整个 .ProseMirror 的中心可能被工具栏挡住。用 query_elements 定位末尾
      .ProseMirror > p:last-child（小标题区是 .ProseMirror > h1:last-child），按新 ref 用 hover 或 click
      滚入视口，确认目标后在同一个 .ProseMirror 写入正文。子节点可能随输入更换，verify_failed 时先查新段落再决定是否补写。
42. 封面单选会被页脚遮罩挡住，选中态只认 input.checked（**必须执行，2026-09-23 实测**）：
    - 「无封面 / 单图 / 三图」这一行位置很靠下（实测 span「无封面」y≈757，视口高 775），
      直接用 text 点会**落在页脚遮罩上**：工具返回 ok、clicked="无封面"，但 elementFromPoint
      命中的是 div.garr-footer-publish-content，三个 radio 一个都没变——看着点了，其实没点上。
    - 做法：用 query_elements 在封面区域找到当前「无封面」对应的可见目标，再按 ref 用 hover 或 click
      滚入视口，由 click 验证落点。若返回 occluded，先核对遮挡内容和原目标。
    - 用 query_elements 读取 input[type=radio] 的 states.checked（article-cover 组内：单图=2 / 三图=3 / 无封面=1）。
      字节的 label.byte-radio **不会**因选中而补上 checked class——按 label 的 class 判断会得出
      「三个都没选中」的错误结论（本轮实测就是这样先误判了一次）。判据见第 26 条。
43. 审核中也能拿公开页复核（**按需，2026-09-24 起默认不在发布 run 内执行**）：
    - 作品列表标题链接可能是 https://www.toutiao.com/item/<19 位数字>/，也可能是后台
      /graphic/preview?pgc_id=<19 位数字>；**这个 19 位数字就是公开文章 ID**，
      可尝试打开 https://www.toutiao.com/article/<19 位数字>/ 复核。
    - **ID 必须满 19 位**：后台/编辑器 DOM 里出现的 pgc_id 属性**可能是截断值**
      （2026-09-23 实测：后台取出 pgc_id=76886379395926 只有 14 位，拼成公开链接直接 404；
      同一篇的真实 ID 是 7688637939592610338）。不足 19 位一律不要当公开 ID，
      宁可回作品列表卡片链接里取，也不要拿短 ID 拼 URL 交差。
    - 状态还显示「审核中」时公开页**已经能打开**，h1 标题与正文都在（本轮实测：提交后列表「审核中」，
      公开页正常读到标题与首段）。所以第 18 / 28 条的公开页抽查**不必等审核通过**，
      不要拿「还没过审」当理由跳过格式复核，也不要为等过审空转（第 18 条）。
    - 若刚提交后直达 /article/<19 位 ID>/ 被重定向到首页，试 /item/<同一 ID>/；
      本轮审核中作品通过 item 入口打开，并规范化跳转到 article 正文。只认打开后的 h1 和正文，
      不能把作品列表存在或 iframe 预览误报成公开页已可读。
    - 默认路径（2026-09-24）：发布 run 在作品列表拿到「标题+状态」即收工；需要公开链接时优先直接用列表卡片上
      的 19 位 ID/链接，取不到就留空（服务端记「已受理」，公开核验由低频只读巡检补），
      不要为它新开标签页、连跳几页或在列表反复刷新。
44. 正文写完必须回读全文，遮罩会静默吞掉段落（**必须执行，2026-09-23 实机踩到**）：
    - 实测：写到第四类时 type_text 返回写成功（verified:true），但那段**根本没进去**——
      .ProseMirror 上方浮着 byte-checkbox-mask 一类遮罩，输入被它吃掉；回读「共 N 字」
      才发觉字数比预期少一大截（本轮 1387 字，少了一整类）。
    - 所以正文写完（不管分了几次写）必须回读一次全文：.ProseMirror 的 innerText 里
      **每一类小标题/每一段导语都能找到**，且字数在目标区间；缺了就补写那一段，
      不要带着缺段去点「预览并发布」——发出去就是残稿。
    - 吞字面前的征兆：页面上有 mask/遮罩层类名（byte-checkbox-mask 等）。
      处置：按 Escape 关闭已确认的遮罩 → 用 query_elements 重查 .ProseMirror，按新 ref 用 hover 或 click
      滚入视口，再在原正文区补写；补写后再回读一次确认。
    - 不要把「验证通过」当成「内容已落盘」：这两件事在头条编辑器里**不总是**一回事。
45. 省 token（**实测成本很高，必须执行**）：
    - 2026-09-23 实测：一篇 1400 字图文整轮消耗 **约 128 万 token**，大头不在写字，
      而在反复全量 read_page——每次全量采集都把整页元素表塞进上下文，几轮下来就很贵。
    - 正文用 fill_editor 整体写入。内置模型可以把已定位的标题与正文填入步骤放在一个 run_plan。
      写完用 query_elements 定向读取「共 N 字」，并按第 44 条核对段落。
    - 查状态（是否跳回列表、有无 toast、编辑器是否清空）优先用 light；
      只有需要定位新元素时才全量，且用最小 maxChars。
    - 用 query_elements 定向读取「共 N 字」、标题 value、radio 的 states.checked 或卡片 href。
      同一目标连续两次定位失败就换手段，不要换选择器空转。
46. 图文排版要在读者页成立（**必须执行，2026-09-23 复核**）：
    - 500 字以上的知识型文章建议用「导语 → 2～4 个小节 → 收束」结构；段落按一个观点切开，
      通常每段 60～130 字，避免一整屏只有连续大段。小节标题写出具体信息，不堆同义口号；
      品牌与产品自然落在解决问题的段落里，避免每节重复硬插。
    - 小标题样式（2026-09-24 提速后为**可选增强**）：先写纯文本「一、」行把全篇一次写完，再对小标题行逐个上样式——
      click 该段 → click selector=".syl-toolbar-tool.header button" → 回读确认生成 heading 节点。
      **同一个标题最多试 2 次**：仍不生成 heading 就保留纯文本「一、」继续，不要为格式反复点工具栏
      （2026-09-23 实测：反复点工具栏 + 每次回读，一篇就多烧 10+ 轮）。
      type_text 输入标题后编辑器已自动生成末尾空 p，就直接写下一段；只有没有空 p 才按 Enter。
      若工具栏弹层遮住正文，先按 Escape 关闭再继续。
    - 发布前回读 .ProseMirror 子节点，确认小标题数量、短段落、顺序、全文字数和首发/封面状态——
      排版以这次**发布前回读**为准（2026-09-24 起，发布后不再默认打开公开文章页复核，见第 18、43 条）；
      只有复核格式事故时才打开公开文章页，确认正文内仍有 heading 节点、标题和每段内容都在、没有字面 Markdown。
      如果读者页只剩长段或标题丢失，排版尚未完成，不能报告为已优化。
47. 标题口径：点名同类产品并列提及（**用户指定默认口径，2026-09-22 提出、2026-09-24 复用并固化**）：
    - 标题里**点名一个同类产品**，用并列句式（如「X 之外，百智云 MCP 补的是什么」）蹭同类搜索词；
      **只并列提及，禁止评优劣、禁止贬损竞品**（不写「比 X 强」「X 已过时」这类判断句）。
    - 点名对象按四类轮换，同批不要连续重复同一个：① Agent 编排平台（Coze/扣子、Dify、n8n、Zapier、Make）；
      ② 通用 AI 助手（ChatGPT、Claude、豆包、通义、Kimi、Gemini）；③ 国内大厂 Agent 平台
      （阿里云百炼、腾讯元器/元宝、火山方舟、智谱清言、百度千帆）；④ RPA 与自动化
      （影刀 RPA、UiPath、集简云、飞书多维表格）。
    - **不能靠标题党凑力度**：第 34 条闸门硬拦诱导词（震惊/必看/揭秘/竟然/错过/内幕/亲测有效/手把手教你），
      标题限 2～30 字；标题必须与实际内容相符（平台点名「标题夸张、诱导点击」属低质处置类型）。
    - 配套动作：正文里对点名的那个产品**补一句客观提及**（它擅长什么、与工具层不冲突），句式逐篇不同，
      避免全批同质化被第 34 条的相似度闸门拦下。
`,

locators: {
    publish: "https://mp.toutiao.com/profile_v4/graphic/publish",
    articles: "https://mp.toutiao.com/profile_v4/graphic/articles",
    articleNav: { text: "文章" },
    title: { field: "请输入文章标题" },
    body: { selector: ".ProseMirror" },
    noCover: { text: "无封面" },
    singleCover: { text: "单图" },
    coverLocalUpload: { text: "本地上传" },
    bodyImage: { text: "图片" },
    previewPublish: { text: "预览并发布" },
    confirmPublish: { text: "确认发布" },
  },
};

export const CSDN_PACK = {
  id: "csdn",
  version: "2026-10-09",
  domains: ["csdn.net", "csdn.com"],
  prompt: `站点规则（CSDN 博客，2026-10-08 实页校验）：
15. 发文走 https://editor.csdn.net/md/。先读取绑定账号作品列表基线。一次任务仅发布一篇。
16. 标题默认隐藏：先 click selector=".article-bar__title-display"，再 type_text selector="input.article-bar__title" 替换标题并确认 verified。禁止改样式强行显示。
17. 正文定位可见 pre.editor__inner；部分版本呈现 CodeMirror。受控发布使用已适配的编辑器流程；当前页面允许普通正文准备时，用 fill_editor(method="insert_text",mode="replace") 写入完整 Markdown，检查全文读回。保留正常空行、列表、代码缩进和围栏，不逐行输入或回车。
18. unsupported_markdown_editor 表示编辑器不支持，立即 done(status=blocked 或 error)。verify_failed 按工具 recovery 提示，仅可用 replace 修复一次原定完整正文，核验成功后继续；input_repair_exhausted 则停止。禁止反复重写、evaluate_js 写入、键盘兜底或绕过模型校验。旧经验与本规则冲突时以本规则为准。
19. 若编辑器折叠，点击当前页面可见的 Markdown 页签恢复。正文在视口外可用 hover 的当前 ref 滚入视口；遮挡时只通过可见的收起/关闭控件处理。读取实时页面定位，不猜不存在的 CSS 或 :has-text 选择器。
20. 正文写完读取核验，先确认 publishing.contentValidation.valid；字数按非空白字符计数，含 Markdown、代码、英文及标点。输入 verified 不代表篇幅合格。超出范围先修改当前原稿，再打开发布设置，不进入标签流程。页面存在“保存草稿”时可保存；不存在则不等待、不猜按钮。
21. 文章标签为必填。先核对 publishing.selectedTags，已有所需标签不重复添加。点击“添加文章标签”(.modal__publish-article .tag__btn-tag)，点击 publishing.tagSearchInput 对应可见搜索框（placeholder 含“搜索”或“自定义标签”），type_text 输入标签，press_key key="Enter" 确认；只有这个焦点允许 Enter。回读 selectedTags 非空才算添加，输入文字和搜索建议不算。搜索不可用可按 publishing.tagCandidates 的 selector/text 点击具体候选。左侧 li/active 仅是标签候选分类导航，不是已选标签。用户未指定时一个相关标签足够。分类仅按当前表单真实必填标记填写；发布前 requiredFieldValidation.ok 必须 true。缺项 blocked 并说明 required_field_missing、field，禁止最终发布。scrollRequired=true 可按精确 ref 最小滚动。已确认标签后先 press_key key="Escape" 关闭标签浮层并回读，仍打开时点击设置标题等可见浮层外区域，或按 tagPickerClose 唯一目标；不关闭整个设置。相同目标失败三次停止。禁止提交快捷键或 submit:true；摘要可选。
22. 最终点击 .modal__publish-article button.btn-b-red，使用当前页面精确 ref，禁止点击穿透遮挡，必须经过服务端一次性发布许可。禁止 evaluate_js、快捷键、自动确认或其他提交旁路。
23. “今日发文额度还有 N 篇”是正常提示；额度不足、额度已用完、已达上限、操作过于频繁、人机验证或登录过期才是阻塞，立即 done 说明原因。
24. 仅成功页 /mp_blog/creation/success/<文章ID> 加“发布成功！正在审核中”，或作品列表中新出现的绑定标题、ID、账号及状态，才是提交证据。保存草稿、弹窗消失不算发布。结果未知时禁止重发；拿到已提交证据即 done，不等待审核、不打开新文章。
25. 配图只用当前页面支持的上传入口和素材库，确认图床地址和正文图片数；需图但无法上传立即 blocked，不改用无图绕过。`,
  locators: {
    editor: "https://editor.csdn.net/md/",
    richEditor: "https://mp.csdn.net/mp_blog/creation/editor",
    markdownView: { text: "Markdown" },
    imageButton: { text: "图像" },
    imageUploadInput: { selector: "input.el_mcm-upload__input" },
    imageConfirm: { text: "确认上传" },
    title: { selector: "input.article-bar__title" },
    body: { selector: "pre.editor__inner" },
    saveDraft: { text: "保存草稿" },
    publish: { text: "发布文章" },
    titleDisplay: { selector: ".article-bar__title-display" },
    tagAdd: { selector: ".modal__publish-article .tag__btn-tag" },
    publishSubmit: { selector: ".modal__publish-article button.btn-b-red" },
    articleManage: "https://mp.csdn.net/mp_blog/manage/article",
    tags: '.modal__publish-article input[placeholder*="搜索"],.modal__publish-article input[placeholder*="自定义标签"]',
    summary: 'textarea[placeholder^="本内容会在各展现列表中展示"]',
    success: "mp_blog/creation/success/",
  },
};

export const BILIBILI_PACK = {
  id: "bilibili",
  version: "2026-09-22",
  domains: ["bilibili.com"],
  prompt: `站点规则（哔哩哔哩 / B 站，图文·专栏投稿）：
15. 投稿只走创作中心，禁止旁路（**必须执行，2026-09-21 实跑**）：
    - 图文/专栏投稿唯一入口：创作中心 https://member.bilibili.com/platform/home → 点顶部「投稿」→
      在二级页签里点「专栏投稿」（a.upload-nav-item，文本「专栏投稿」），最终落在
      /platform/upload/text/new-edit。
    - 三个死路列别试：/platform/upload/text/frame 会重定向回创作中心首页；
      space.bilibili.com/<uid>/upload/opus 是空间图文列表页（不是编辑器）；
      /platform/upload-manager/article 是视频稿件管理（不是专栏）。专栏对应的是
      /platform/upload-manager/opus（左导航「图文管理」）。
    - 登录账号只认页头指向 space.bilibili.com/<uid> 的链接。www.bilibili.com 与空间页也能读取；视频卡片、UP 主名和文章作者不是当前登录账号。
    - 编辑器主体在**同源 iframe** member.bilibili.com/york/read-editor 里（草稿箱是 read-draft）。
      从 read_page 的 iframes 中按编辑器 URL 取得 sessionId，再用 query_elements(frame=该 sessionId)
      在原内嵌页获取当前 ref，由 click、type_text 或 fill_editor 使用。无法确认编辑器 iframe 时停止写入。
16. 标题与正文（**必须执行**）：
    - 标题是 textarea.title-input__inner，占位「请输入标题（建议30字以内）」，用 ref 直接 type_text；
      写完读回 value 一致即可。
    - 正文是富文本 .tiptap.ProseMirror（contenteditable，占位「请输入正文」，右下角「0/100000」字数）。
      **它不是 markdown**：不要往正文里写 ## / ** / \`\`\` 这类语法，会被当普通文字原样显示。
      段落就是行；用 frame 或当前 ref 一次性 fill_editor(method="insert_text") 写全文，写完回读段落数与字数确认（旧实测例：2300 字 → 91 个 p）。
    - 专栏标签在**正文里**用 #文案# 直接输入（页面自带提示「专栏标签改为在正文内直接输入 #文案# 来添加啦」），
      没有单独的标签输入框。
17. 配图：封面走发布设置（旧扩展实测路径，需在云会话核对控件）：
    - 工具栏是**自定义元素**（eva3-toolbar-image 等，空标签、无子节点、无 role），可能不在 read_page
      的交互列表中。在编辑器 frame 中用 query_elements(selector="eva3-toolbar-image",visibleOnly=true) 确认唯一工具栏目标，再按 ref 用 hover 或 click。
    - 封面（实测走通的路）：先点编辑器右下「发布设置」露出面板 → 「自定义封面」默认是**关闭的开关**
      （.vui_switch--switch，aria-checked=false；不打开就没有上传入口）→ 打开后出现 .select-cover
      「添加封面 | 支持扩展名：.jpg/.png，建议不低于600x336 像素的图片(非gif图)」→ 点它，页面会在
      **同源 iframe 内**生成隐藏 input[type=file]（accept=.jpg,.jpeg,.png）。
    - 在该 iframe 中用 query_elements(selector='input[type=file][accept*=".jpg"]',visibleOnly=false)
      查当前弹出的隐藏文件输入框。确认唯一对应封面的节点，再用 upload_file(frame=该 sessionId,ref=文件输入框的 ref,
      files=任务授权素材 UUID 列表)。保留输入框在原页面。
    - 注入后 upload_file **可能报 verify_failed（假失败）**——页面其实已经收到文件并弹出了裁剪框
      （.vui_image-crop，文案「选择封面的截取位置 | 截取展示区域 | 效果展示 | 取消 | 确定」）。
      **判据看弹层，不要据 verify_failed 重传**。
    - 点裁剪弹层里的蓝色「确定」→ 发布设置里出现 .selected-cover 缩略图（img.src 形如
      https://i0.hdslb.com/bfs/new_dyn/...）即封面设置成功；未设置时该区只有「添加封面」文字。
    - 配图只做补充：一篇一张即可，不拉伸、不裁掉品牌名与核心标题。
18. 发布与提交证据（**必须执行**）：
    - 提交点编辑器的蓝色「发布」（button.vui_button--blue；同一行还有「保存为草稿」，别点错）。
      「保存为草稿」只证明草稿，不算发布。
    - 成功判据：出现弹层「你的专栏已提交成功 | 点击查看」。
    - 复核：member.bilibili.com/platform/upload-manager → 左导航「图文管理」（/upload-manager/opus），
      列表在**同源 iframe** member.bilibili.com/opus/management 里。用 read_page 找到该 iframe 的
      sessionId，再用 query_elements(frame=该 sessionId,text=本稿标题) 查图文列表。
      公开链接形如 https://www.bilibili.com/opus/<id>（space.bilibili.com/<uid>/article 也能看到）。
    - 拿到证据后立刻 memory_remember + done，禁止再改草稿或发第二篇。
19. 额度按账号等级（**必须执行**）：专栏可发数在草稿箱页常驻说明——「需 LV1+；账号等级 LV1-3，
    每天可发布 1 篇专栏；账号等级 LV4-6，每天可发布 5 篇专栏」。这是**真实上限**，不是提示：
    命中时不要换稿重试，直接 done 说明今日已满。
20. 单次任务默认只发一篇；登录墙/人机验证出现则 done 说明被挡。禁止用 evaluate_js 合成点击/输入，
    也禁止用 evaluate_js 改编辑器样式。

21. 复核发布结果可以走公开检索，不必占用用户页签（**2026-09-22 实测有效**）：
    - 场景：没拿到受控页签、无法打开「图文管理」逐条核对时，用公开接口交叉验证。
    - 方法：api.bilibili.com/x/web-interface/search/type?search_type=article&keyword=<标题 URL 编码>，
      按返回里的 mid 过滤出本号结果（本批实测 mid 346746046）。命中即已公开；返回 code -412 是风控限流，
      隔 8~10 秒重试，**不要当成"没发出去"**。
    - **必须做对照**：同批已确认发出的篇目也要各检一次，确认接口对本号有效、索引已覆盖同一时间窗
      （实测 20:41 / 20:42 / 20:45 发的四篇都能检索到），此时某篇 0 命中才可以判"未发布"。
      不做对照就下结论＝把"索引延迟"误判成"发布失败"。
    - 本次就是这样做定案的：同批 4 篇命中、1 篇 0 命中 → 判定该篇未发布（应仍在草稿箱），而不是继续等或盲重发。
`,
  locators: {
    home: "https://member.bilibili.com/platform/home",
    editor: "https://member.bilibili.com/platform/upload/text/new-edit",
    editorFrame: "https://member.bilibili.com/york/read-editor",
    draftFrame: "https://member.bilibili.com/york/read-draft",
    columnTab: { text: "专栏投稿" },
    title: { selector: "textarea.title-input__inner" },
    body: { selector: ".tiptap, .ProseMirror" },
    publishSettings: { text: "发布设置" },
    coverSwitch: { selector: ".vui_switch--switch" },
    coverAdd: { selector: ".select-cover" },
    coverSelected: { selector: ".selected-cover" },
    submit: { text: "发布" },
    saveDraft: { text: "保存为草稿" },
    opusManage: "https://member.bilibili.com/platform/upload-manager/opus",
    opusListFrame: "https://member.bilibili.com/opus/management",
    publicOpus: "https://www.bilibili.com/opus/",
    successToast: "你的专栏已提交成功",
  },
};

export const MEDIUM_PACK = {
  id: "medium",
  version: "2026-09-03",
  domains: ["medium.com"],
  prompt: `站点规则（Medium）：
15. 发文只走新文章编辑器，禁止旁路：
    - 直接打开 https://medium.com/new-story，或复用已有 Medium 标签再 navigate 到 /new-story。首页点 Write 也可以，但最终必须落在 /new-story 或 /p/<id>/edit。
    - Medium 是**一个 contenteditable 里多段 graf**：标题 = h3.graf.graf--title（占位 Title），正文 = p.graf.graf--p（占位 Tell your story…）。禁止对整个 #editor_N / .postArticle-content 做 type_text replace——会把标题+正文一起覆盖，编辑器不认、Publish 不激活。
    - 标题：click 或 type_text 的 field="Title"（或 text="Title"），只输入一句标题。
    - 正文：点 “Tell your story…” 后再 type_text field="Tell your story"（或当前正文段落），一段一段写。灰色占位（<font color="#b3b3b1"> 或 graf--empty）视为空段，用 replace 整段覆盖，不要 append。
    - 换段：Enter **不会**新开 graf。把光标移到段末（可先 press_key End）再 press_key Shift+Enter。不要一次塞整篇 HTML，也不要用 evaluate_js 拆段或改 graf。
    - 禁止 evaluate_js 探测/改 innerHTML / 禁止 dispatchEvent 合成输入：Medium 自动保存认真实输入事件，合成 DOM 会出灰字 div，页面提示 “Publishing will become available after you start writing”。
16. 保存失败立刻停手（**必须执行**）：
    - 顶部红条 “Something is wrong and we cannot save your story” = 草稿损坏。不要继续写、不要点 Publish。
    - 立刻 navigate 到干净的 https://medium.com/new-story 重来，同一任务最多 2 次。仍失败就 done 说明保存失败，不要空转。
    - 保存正常的信号：顶部 Draft saved / Saving… 消失，或 URL 变成 /p/<id>/edit。
17. 发布是两步，不是一键：
    - 确认标题+至少一段正文已写入、保存成功、Publish 不再显示 “Publishing will become available after you start writing”。
    - 点顶部 Publish → 侧栏里点 Publish now / Publish anyway（可能还要填 tags，按页面实际点；不要用哈希 class）。Publish now 只是侧栏按钮，点到了也不算已发布。
    - 禁止 evaluate_js 点发布按钮。
18. 提交证据（**必须执行**）：取得任一条后立刻 memory_remember + done，禁止再改草稿或发第二篇：
    - URL 变成 /p/<id>/submission（发布确认页）；
    - 页面出现 “Your story has been published and sent!”；
    - 已发布文章页 /@handle/slug-<id>（不再是 /edit 或 /new-story）。
    - “Draft saved” / “Publish now” 只证明草稿或侧栏打开，不等于已发布，不得据此 done。
19. 24 小时 2 篇限额（**必须执行，系统会二次确认后暂停任务**）：
    - toast/红条出现 “The author of this story has published or scheduled the maximum of two stories in the past 24 hours” 不是发布成功（文案里的 published 不算证据）。
    - 必须再 click 一次 Publish / Publish now。若仍是同一限额提示，系统会暂停本设备全部 Medium 定时任务与智能循环，约 24 小时后自动恢复。
    - 记下当前草稿 URL（必须是 /p/<id>/edit）。到期后只打开该草稿续发，禁止 /new-story，禁止另写一篇，禁止改写已发布的两篇。
    - 二次确认后立刻 memory_remember（草稿 URL + 限额）并 done，说明已排队续发。微博等其他站点任务不要停。
20. 单次任务默认只发一篇。未拿到第 18 条证据前禁止声称已发布。登录墙/人机验证出现则 done 说明被挡，不要硬过。`,
  locators: {
    write: { text: "Write" },
    title: { field: "Title" },
    body: { field: "Tell your story" },
    publish: { text: "Publish" },
    publishNow: { text: "Publish now" },
    saveError: "Something is wrong and we cannot save your story",
  },
};

export const WEIBO_PACK = {
  id: "weibo",
  version: "2026-10-08",
  domains: ["weibo.com", "weibo.cn"],
  prompt: `${WEIBO_WRITING_PROMPT}\n\n站点规则（微博）：
15. 发帖只走首页 composer，禁止旁路：
    - 打开 https://weibo.com 或复用已有微博标签（消息/热搜/首页都算同站，navigate 到首页再发帖）；用 type_text 写入发帖框，再用 click 的 text="发送"（不要 selector 哈希 class）。
    - 禁止 evaluate_js 调用 .click()/dispatchEvent 点发送：合成点击 isTrusted=false，核验账本不记 commit，会导致「已发出去却 done 不过」。
    - 不要用 submit_and_confirm 的 text="发送" 盲点——先 read_page 拿到发送按钮，或直接 click text="发送"。
16. 提交证据（**必须执行**）：点发送后看 click 返回的 after（发送类点击会等多几秒等异步清空）：
    - after.toasts 含「发布成功」即完成；toast 一闪而过经常捞不到，after.editorCleared=true（发帖框从有字变空）同样算已发布。
    - 发送按钮变 disabled / 时间线顶部出现新帖是辅助信号，不要为此反复 snapshot 或 evaluate_js。
    - 取得任一条证据后立刻 memory_remember + done。禁止换话题再发第二条来「补证据」。
17. done 被拒 unverified_complete：提交结果尚未确认，停止撰写新内容。已提交则用 light read_page 核实；editorCleared=true 或成功 toast 出现后再 done。未登录或无法继续时立即调用 done，status 填 blocked 或 error，并说明原因。不要反复点「发送」，更不要换话题。
18. 热搜/浏览：直接打开已知 URL（如 /hot/tech），不要对热搜页反复全量 read_page/snapshot。读榜用正文摘要即可，不要 evaluate_js 扫 DOM。
19. 单次任务默认只发一条。任务没要求连发时，commitCount≥1 或 editorCleared 后禁止再 type_text 进发帖框。
20. 通过「发文」模式派发的受控任务，以冻结任务和服务端闸门为准：先读本人 /u/<绑定UID> 主页基线，再到首页 composer 写正文和上传配图。没有独立标题，不创建头条文章；只有 composer 内的发送可最终提交。成功 toast、editorCleared 不作为正式回执，必须只读核对本人主页新增微博的完整正文、图片数量、作者和正式链接。只可展开本人主页新增微博正文中的“展开/展开全文”以回读全文，其余点击仍被禁止；读不到则保持结果待确认，禁止重发。`,
  locators: {
    composer: { text: "发微博" },
    send: { text: "发送" },
    successToast: "发布成功",
  },
};

// 百家号图文发布（2026-09-18 全链路 + 连发 10 篇沉淀：contenteditable 标题、198×148 封面格、确定(1)）
export const BAIJIAHAO_PACK = {
  id: "baijiahao",
  version: "2026-09-19",
  domains: ["baijiahao.baidu.com"],
  prompt: `站点规则（百家号）：
15. 发文只走创作中心编辑器，禁止旁路：
    - 入口是左侧栏顶部的「发布作品」按钮（不是顶栏 AI 助手/消息那一排），点它直达
      /builder/rc/edit?type=news。URL 变了才算进编辑器；换页后旧 ref 全部 stale_ref，必须重新 read_page。
    - 点「发布作品」用 read_page 的 ref（或命中 div[class*=button] 的 selector），**不要用 text**：
      按钮内的文字层与图标是同父兄弟，中心点落在图标（SVG）上，遮挡守卫会判 occluded。这是定位问题、
      不是页面故障——换外层节点即可，不要去找遮罩、不要按 Escape 瞎关。
    - 标签被用户收回（released_by_user）后旧 tabId 作废：tabs_create 打开
      /builder/rc/edit?type=news 拿新 tabId，不要对着已释放页签重试。
16. 标题**不是** textarea，是主文档里一篇约 558×39 的 contenteditable（class 含 FeEditorApp 与 editor，
    在标题区 y≈180）。selector="textarea" 会写进右侧 AI 助手（#inputTextArea，占位「输入关键词/事件观点等一键生成内容」），
    工具回报 verified=true 但文章标题仍空。用 query_elements 在主文档查
    [contenteditable=true][class*="FeEditorApp"][class*="editor"] 的候选，按标题区结构识别准确的 ref。
    需要滚入视口时对该 ref 用 hover。对正确 ref 用 type_text，回读同一标题框是否包含目标标题。
    标题限 2～64 字。
17. 正文是 UEditor，位于**同源 iframe**：
    - 用 read_page 的 iframes 确认当前编辑器，取对应 sessionId。在该 frame 调
      query_elements(selector="body[contenteditable=true]") 并确认正文 ref，按第 24 条写入。
    - 写入后仍在同一 frame 用 query_elements 核对正文片段和段落；需核查长文时在当前 frame 对正文使用有限的只读表达式。
      登记是否成功仍看页面「字数 N」和原发布控件状态。禁止脚本改 innerHTML 或合成输入。
18. 封面必填，且没有「无封面」选项（只有 单图 / 三图）：
    - 不选封面点「发布」会被静默拦下：toast「请添加封面」、URL 不变、无对话框——别当成"点了没反应"，
      更不要反复点发布；发布前先确认封面区已有缩略图。
    - 封面区默认在视口下方。用 query_elements 按「选择封面」与当前格子结构查到目标，按 ref 用 hover
      或 click 滚入视口。198×148 的格子中取第 21 条所述可交互的内层，外层 list 的点击可能不打开弹层。
    - 弹层出现「本地上传 / 封面预览(4:3) / 取消 / 确定」才算打开。用 query_elements(visibleOnly=false)
      查该弹层内接收图片的隐藏 input[type=file]，再按 ref 用 upload_file 传任务授权的素材 UUID。
      「确定 (1)」证明已选中 1 张；收到 verify_failed 时先查此页面状态，确认已选中后继续。
    - 弹层中央约 678×381 的 canvas 是**封面预览(4:3)**，不是遮罩。必须点「确定 (1)」；点完封面区
      出现 198×148 缩略图和「编辑 / 更换」，才算封面落位。
19. 发布与核验（**必须执行，缺一不算发布**）：
    - 成功判据：点底部「发布」后 URL 跳到 /builder/rc/clue?...&from=news（或 /builder/rc/content），
      且出现 toast「文章发布成功」。
    - 再打开 /builder/rc/content 用列表核对：标题行出现、状态「已发布」（或「审核中」）、总篇数 +1。
    - 只有 toast、只有按钮变化、或仍停在 /edit 都不算已发布；不要反复点发布，也不要守着等「审核中」
      变「已发布」（过审是异步的，等待纯属浪费步骤）。
20. 并发纪律：百家号与今日头条分属不同站点，但同一个浏览器上并行仍会互相干扰（焦点/滚动/弹层）。
    有整点定时任务在跑时，先确认它不在同一站点；页签认领只保护同页，跨页的换页与按键拦不住。
21. 封面入口有两种形态，进编辑器先看清是哪一种（**必须执行，2026-09-19 实跑修正**）：
    - **没有封面**：封面网格里 198×148 的格子有多层嵌套，只有**最内层 cursor:pointer** 那层点得开弹层
      （class 形如 ...-content / ...-coverWrapper）。点外层 ...-item 会回报 clicked:选择封面 但
      弹层不开——这是定位问题，不要当成页面故障去翻遮罩。
    - **已有封面**：草稿残留会带上一篇的封面（见第 23 条）。此时网格消失，只剩 198×148 缩略图加
      hover 浮层「编辑 / 更换」。先对缩略图用 hover；旧页面也曾需要轻点缩略图才出现浮层。
      层出现后用 query_elements 按可见文案「更换」找 28×14 的小按钮，按当前 ref 点它。
    - 弹层判据：出现「本地上传」+「封面预览 (4:3)」+「取消 / 确定」。按第 18 条定位图片输入框并上传，
      用「确定 (1)」核对已选中 1 张。
      点「确定 (1)」后封面区出现 198×148 缩略图与「编辑 / 更换」才算落位。
22. 草稿是**异步 restore** 的，写入前必须等（**必须执行，否则正文会凭空消失**）：
    - 进 /builder/rc/edit 后编辑器先渲染、草稿后到。在 restore 完成前 type_text，内容会被服务端草稿覆盖。
      症状：标题还在（标题框是后填的）、**正文空**、编辑器底部「字数 0」、正文占位「请输入正文」还在、
      点「发布」可能报 not_found（页面正被 React 重渲染）。
    - 做法：等标题 contenteditable（约 558×39）出现后**再多等几秒**才写正文；写完等 3 秒复核，
      掉了就重写；**点「发布」前再复核一次**正文，为空就重写再发。
    - 每次复核先用 read_page 更新当前 iframe 的 sessionId，再按第 17 条查正文。草稿恢复或 React
      重渲染可能换掉 iframe；旧 frame/ref 返回 stale_ref 时重新读取并确认当前正文。
23. 同一账号只有一份草稿，禁止并发写入（**必须执行，2026-09-19 实测**）：
    - 百家号草稿是**账号级**的。同一账号若有第二个发布源（另一个浏览器 / 客户端 / 手机 App / 另一个
      自动化）在写或发布，草稿会被对方刷回：刚写的正文消失、「字数 0」、发布按钮报 not_found。
    - 看到「刚写好的正文自己没了」时，**不要连点发布、不要反复重写**：先确认是否存在第二个发布源；
      有就停下等对方结束。两边互相覆盖不只是白干，密集互发还可能触发风控。
    - 核对旁证：内容管理里出现自己没写过的标题（常见是同主题的改写版）＝ 账号有并发写入方。
24. 正文必须逐字符真实按键（**必须执行，2026-09-19 实测**）：
    - UEditor 只认真实键盘事件。用 insertText 一次写入时，正文会出现在 DOM 里（能读到字数），但
      **编辑器的「字数 N」一直显示 0**，且底部「发布」按钮保持 disabled——表现为点发布报 not_found。
    - 旧实测需要逐字符按键，云工具可对同一 frame 内的正文 ref 使用 type_text(charByChar=true)，
      一次完整输入上限是 500 字符。超上限或 verify_failed 时先核对实际正文和页面登记，不要盲目重写；
      正文未完整登记时先停，交代当前输入限制和状态。
    - 复核正文长度仍要穿透 iframe 读（见第 22 条），「字数」只是登记信号，不是内容信号。
25. 发布按钮 disabled 的判读（**必须执行**）：标题、正文、封面都齐、底部却显示「字数 N已保存」而
    「发布」按钮 disabled: true、且页面**没有任何提示文案**——这不是按钮坏，常见两种原因：
    - 内容没被编辑器登记（见第 24 条，改用 charByChar 重写正文即可恢复）；
    - **同账号有另一个会话正持有这份草稿**（第 23 条）。此时无论怎么写都发不出去，继续点只会空耗步数。
    处理：先按第 24 条重写一次正文并复核「字数」；仍 disabled 就按第 23 条停下查并发源，不要连点、
    不要重开编辑器、不要换稿试。
26. 每日发文上限（**必须执行，2026-09-19 实跑确认**）：百家号该账号当日发到 **23 篇**后，编辑器底部
    「**发布**」与「**定时发布**」按钮**双双静默禁用**（disabled: true），而「存草稿」「预览」仍然可用，
    页面**没有任何文案提示**（无 toast、无弹窗、无告警）。此后连续 1 小时 20 分多次尝试均无法发布。
    - **判据（不要靠文案，靠按钮态）**：标题、正文（已登记「字数 N」）、封面都齐，点「发布」无反应、
      按钮 disabled、同时「定时发布」也 disabled、而「存草稿/预览」可用 ⇒ 判定为**当日发文上限已到**。
      注意区分第 25 条：内容没登记时只有「发布」受内容约束，不足以据此判定上限。
    - **动作**：立即停止发布。不要再点发布、不要重开编辑器、不要换稿试（上限按账号计，与稿件无关）。
      剩余稿件**存草稿**（草稿不计入当日发布数），次日续发；当日草稿会正常出现在内容管理的草稿筛选里。
    - 收敛动作：memory_remember 记下「当日 23 篇已达上限 + 命中时间」→ done，并在总结里写明今日已发篇数、
      最后一次成功发布时间、以及「发布/定时发布 双禁用」这个判据。
    - 其他风控文案（「上限 / 次数已用完 / 发布过于频繁 / 请稍后再试 / 验证码 / 人机验证 / 账号异常 /
      禁止发布」）出现时同样立即停止，处置方式相同。`,
  locators: {
    composer: { text: "发布作品" },
    title: { selector: '[contenteditable=true][class*="FeEditorApp"][class*="editor"]' },
    body: { selector: "body[contenteditable=true]" },
    coverItem: { text: "选择封面" },
    coverLocalUpload: { text: "本地上传" },
    coverConfirm: { text: "确定 (1)" },
    send: { text: "发布" },
    successToast: "文章发布成功",
    articles: "https://baijiahao.baidu.com/builder/rc/content",
  },
};

export const JUEJIN_PACK = {
  id: "juejin",
  version: "2026-09-20",
  domains: ["juejin.cn"],
  prompt: `站点规则（掘金）：
15. 发文只走编辑器 https://juejin.cn/editor/drafts/new?v=2 ，禁止去首页找入口。
    标题是 input.title-input（占位「输入文章标题...」）。正文是 ByteMD + **CodeMirror 5**
    （编辑器外层 .CodeMirror）。写标题和正文要分别定位。旧实测曾把正文追加进标题框，
    写完查标题值与正文长度，任一目标定位不明确时停止写入。
16. 用 query_elements(selector=".CodeMirror",visibleOnly=true) 确认唯一编辑器外层，再用
    fill_editor(method="insert_text",mode="replace") 写入完整 Markdown 并以编辑器模型读回为准。
    旧扩展实测编辑器变更后自动保存，URL 变成 /editor/drafts/<id>，页面标题也带上文章标题。
    在当前会话确认实际读回和保存状态，再进入发布设置。
17. 发布设置是页面内嵌面板，不是弹层（**必须执行**）：分类是必填（.category-list，选项为
    后端 / 前端 / Android / iOS / 人工智能 / 开发工具 / 代码人生 / 阅读）；标签入口
    .tag-input .byte-select__wrap，点开后在候选里选，**一个账号最多 3 个标签**。候选列表靠下的项会
    报 occluded，优先用搜索框过滤再点；如果搜索框（.tag-input input）也被遮挡，用 query_elements
    在当前候选列表按目标文案查可见候选，按新 ref 用 hover 或 click 滚入视口。
    旧实测候选里没有「安全/隐私」这类标签，技术选题常用「人工智能 / AI 编程 / 架构 / GitHub」，以当前候选为准。
18. 提交要认「确定并发布」（**必须执行**）：头部按钮是 button.xitu-btn:not(.btn-drafts)。点一次展开
    发布面板（分类/标签所在地），面板里另有「取消」和「确定并发布」两个按钮——**别用 .byte-modal 判
    定弹层**，实测 .byte-modal 存在但为空、按钮不在其中（2026-09-20）；用 query_elements
    查当前发布面板中可见且文案等于「确定并发布」的唯一按钮，按其当前 ref 提交。
19. 成功判据（**必须执行**）：URL 跳转 /published 且页面标题「发布成功」= 已提交；再看
    https://juejin.cn/editor/drafts 草稿箱里该草稿是否消失。**作者主页列表与站内搜索可能滞后**：
    涉及具体厂商争议等敏感选题会先进人工审核，公开页暂时搜不到，这同样不是失败信号。定向证据：
    URL 出现 https://juejin.cn/post/<id>，或作者主页 /user/<id>/posts 列表里出现该标题。
19b. 弹层展开时**禁止导航走开**（**必须执行，2026-09-20 实测**）：点完「发布」、确认弹层已展开后，
    若跳去别的页面，这次提交就作废、稿子退回草稿（要到草稿箱里重新打开、重走发布流程）。**发布后 /editor/drafts/<id> 仍然打得开、内容还在，这不是失败信号**——实测
    文章已发出、草稿箱里那条已经消失，但编辑器草稿页照常打开。判定只看公开页与草稿箱，别被草稿页误导。
    编辑已发文章的入口按钮文案会从「发布」变成「更新」。
20. 内容标准：掘金有审核，别写营销稿。要求正文 ≥800 字、Markdown 结构清楚（## 小节、代码块成对）、
    结论要有依据、把不确定的地方写明「我无法核实」，不要编造事件细节。`,
  locators: {
    editor: "https://juejin.cn/editor/drafts/new?v=2",
    drafts: "https://juejin.cn/editor/drafts",
    title: { selector: "input.title-input" },
    body: { selector: ".CodeMirror" },
    category: { selector: ".category-list" },
    tagAdd: { selector: ".tag-input .byte-select__wrap" },
    publish: { selector: "button.xitu-btn:not(.btn-drafts)" },
    publishSubmit: { selector: ".ui-btn.btn.primary.medium" },
    article: "https://juejin.cn/post/",
  },
};

export const DAYU_PACK = {
  id: "dayu",
  version: "2026-09-22",
  domains: ["mp.dayu.com", "dayu.com"],
  prompt: `站点规则（大鱼号）：
15. 发文只走创作后台编辑器 https://mp.dayu.com/dashboard/article/write ，不要从首页/信息流找入口。
    标题是主文档里的 input#title（占位「在此输入文章标题，最少5个字」）。用 query_elements 确认目标；
    如需滚入视口，对当前 ref 用 hover。再用 type_text 写入，回读 value 等于目标标题。
    **标题上限 50 字**（页面右上角计数器形如 19/50），最少 5 字；作者名称是另一个输入框（计数器形如 3/10，上限 10 字）
    且旁边有「设为默认作者」——不改它就直接用默认作者，别把标题写进作者框。
16. 正文是 **UEditor**：主文档有 #ue_editor 容器，真正的编辑体在同源 iframe（#ueditor_0）里。
    用 read_page 找到编辑器内嵌页的 sessionId，再在该 frame 内用 query_elements 查可编辑的正文 body。
    写入用 fill_editor(method="insert_text",mode="replace")，读回正文和段落边界，再核对页面是否已登记。
    打开编辑器时可能带出上一篇草稿；发现已有正文，先确认是本稿且允许覆盖，否则保留旧稿并停下说明。
    段落用清楚的纯文本分行；需要样式时用编辑器支持的格式。**不要带 Markdown 记号**（大鱼不解析 ## 与 **）。
17. 发布前必填项（**2026-09-21 实跑修正，与旧记录不同**：大鱼号「创建图文」页**没有**分类与标签字段，
    不要去找、更不要因此卡住）：
    a) 「信息来源」单选 7 项（无需标注 / AI生成 / 虚构演绎 / 营销信息 / 转载 / 个人观点 / 不适宜未成年人），
       页面默认已选「无需标注」——**发布前回读一次 checked**，若全未选中必须显式点选一项；
    b) 作者名称保持默认即可；
    c) 横版封面必填（见第 18 条）；竖版封面非必填但**建议配**（页面原话「配置合规、完整的竖版封面有利于推荐」）。
18. **封面必填，而且必须有图**（大鱼没有「无封面」这一档）：
    - 不选封面点「发表」，会弹层文案「请完成三图封面设置」，另带「取消 / 下一步」和
      「暂无可用图片，最小尺寸限200*96像素」——这不是页面故障，是缺图，补图即可。
    - **默认停在「三封面」，而三封面要三张图**：只填一格点「发表」必被「请完成三图封面设置」拦下。
      先切「单封面」再设一张图；切完必须回读封面格子只剩 1 个（\`[class*="cover-item_set"]\` 计数）再往下走，
      点一次不生效就重试一次，别直接去点发表。**切换要点 div.w-radio 那个圆圈本身**（点文字/父级无效，
      详见第 28 条），回读 w-radio_checked 确认。
      「设置封面」是 DIV，历史布局中常被底栏 .w-btn-toolbar 遮挡。按第 30 条查当前可见槽位，
      用 hover 或 click 自动滚入视口；仍被遮挡就先处理当前可见的遮挡，保留原定位证据。
    - 弹层打开后上传本地图片，并**等到封面预览区出现缩略图**（不是空槽、不是「暂无可用图片」）才算落位。
19. **图怎么进素材库，以及「不能歪」怎么保证**（2026-09-21 实跑打通，「大鱼必须用图」的正解）：
    a) 封面弹层（.article-material-image-dialog）**自己不带上传入口**：库空时只显示「暂无可用图片，
       最小尺寸限200*96像素 | 取消 下一步」。所以图要先通过**正文编辑器**进素材库。
    b) 放图：点 UEditor 工具栏的 \`.edui-for-pic\` → 弹层「上传图片 | 个人素材库 | 添加本地图片
       （单张限 5M）」→ 用 query_elements(visibleOnly=false) 查弹层所在 frame 或主文档中的
       \`input.webuploader-element-invisible\`，确认唯一文件控件后按其 ref 用 upload_file 传本任务授权的素材 UUID。
       **upload_file 会回报 verify_failed「file input 已从页面消失」——这是假报错**（WebUploader 重建了 input）：
       判据看弹层里是否出现该文件名与 \`mp.dayu.com/dayu/image?t=...\` 图床地址，出现即成功，禁止重传。
    c) 点「确认」→ 图进正文（在编辑器 frame 内用 query_elements(selector="body img",visibleOnly=true) 确认出现图片）+ 进个人素材库 → 再打开封面弹层即可选到，
       选中后封面区出现缩略图（实测 238×134）才算挂上；接着若弹层还有「下一步」，走完它。
    d) **不能歪**：横版封面槽是 16:9 观感，只用横版图（1920×1080 或 2.35:1）。竖图（3:4、9:16）和方图（1:1）
       塞进横版槽会被居中裁切或拉伸，看起来「歪」。上传前先在**本机**居中裁到 16:9 再缩放到 1920×1080
       （不拉伸、不旋转、不放大），再上传；平台侧裁剪框不总是可用，能在本地下手就别指望事后调。
       竖图与方图留给正文内配图，不要拿去做横版封面。
    e) 元素定位：点封面格子要认 \`[class*="cover-item_set"]\`（约 240×137 那一层）；点它内部的文字节点
       （约 238×21）或外层 list 都不会开弹层——定位问题，不是页面故障。
20. 提交是**两步**（2026-09-21 实跑修正，旧记录里的「确定并发布」已不存在）：固定底栏 div.w-btn-toolbar
    里的 button.w-btn（文案「发表」）→ 右下浮层 .widgets-pop「文章预览」里的**「确认发表」**（详见第 29 条）。
    同栏还有「预览 / 清空 / 保存」，别点错；点了「保存」只会存草稿。
21. 成功判据（**必须执行，缺一不算发布**）：URL 跳到 https://mp.dayu.com/dashboard/contents （或作品列表页）
    且列表里能按标题搜到该篇、状态为已发布/审核中。只有弹层消失、只有按钮变化都不算。
    发布后**必须打开公开页**抽查一篇，确认没有 Markdown 残留（##、** 计数为 0）。
22. 底栏常驻「今天剩余：N 篇」＝当日发文额度。发到 0 就停，不要连点「发表」试探——
    大鱼超额是静默失败，连点只会白耗步骤。
23. **点「发表」没反应时，先按下面三类排查，别急着判「编辑器僵死」**（2026-09-21 实跑修正：
    旧版本条把静默无反应一律归为实例卡死，会让人反复重载而错过真因）：
    ① **内容没登记**（第 27 条）：旧扩展实测仅改编辑器内容时界面可见但应用状态仍为空，发表无回执，
       重载后草稿也为空。结合当前正文和可见的校验提示核对登记；先确认原提交结果，再决定是否修复原稿。
    ② **少了第二步**（第 29 条）：点了底栏「发表」后浮层 .widgets-pop 里的「确认发表」没点 →
       表现为「点了没反应、URL 不动、额度不减」，其实预览浮层已经开了。
    ③ **必填项没齐**：信息来源没选（radio 一个都没选中）、封面没配（第 18/28 条）——大鱼对这几项多为静默拦截。
    三类都排掉、且**重载后依然**「保存/设置封面」都点不动，才按实例卡死处理：navigate 重载
    https://mp.dayu.com/dashboard/article/write 恢复，不要在同一页反复重试。
24. 旁边两个地址：作品列表 https://mp.dayu.com/dashboard/contents ，草稿箱 https://mp.dayu.com/dashboard/draft 。
    发布前若发现草稿箱里已有上一篇残留，先确认它不是本次要发的内容，避免把旧稿当新稿发出去。
25. **实名认证横幅不是发文闸门**（**2026-09-21 实跑证伪旧结论**）：
    - 素材页/后台顶部可能出现横幅「根据国家互联网用户实名制相关要求…您需要完成实名认证才可以在大鱼号平台
      发布内容」。**这条横幅不影响发文**：实测在挂着该横幅的账号上连续发出 7 篇（全部「已发布」）。
    - 因此**禁止**以这条横幅为由停下不发或让用户去认证。判能不能发只看第 21 条的成功判据，不看横幅。
    - 旧版本条曾把横幅当账号级闸门、并要求「点发表静默无反应就判实名问题」——那条结论是错的：
      静默无反应的真实原因是内容没登记 / 少点「确认发表」/ 必填项没齐，按第 23 条排查即可。
26. 用 query_elements 读取当前控件，再按其 ref 调用 click；目标在视口外时可用 hover 滚入视口。
    编辑器和上传控件在内嵌页时保留原 frame，刷新后使用新 sessionId 和 ref。
27. **正文必须用「真实输入事件」灌入，否则发表静默无反应**（2026-09-21 实跑定位，本轮最大的坑）：
    - 旧扩展实测直接改编辑器 DOM 时，**页面应用的内部状态仍是空的**：
      表现是标题/正文/封面看起来都齐了，点「发表」**什么都不发生**（无弹层、无 toast、无校验提示、
      URL 不动、「今天剩余」不减），而且**重载后草稿全空**（应用从没登记过这份内容）——极易误判成
      "账号实名闸门"或"页面卡死"，然后在封面上反复折腾白耗步数。
    - 正文用 \`iframe#ueditor_0\` 对应的 frame 和当前正文 ref 调用 fill_editor(method="insert_text")，
      标题用主文档的 \`#title\` 调用 type_text。写完核对编辑器内容和页面校验状态。
    - **判别"登记成功没有"**：点「发表」后是否**出现校验提示**。出现提示（如「请完成三图封面设置」）
      说明应用已开始校验，解决实际提示项。完全静默时先查原页面的预览层、提示和作品列表；
      已确认未提交且原稿未登记时再修复输入。禁止用脚本改正文或合成点击。
28. **封面模式的选择控件是 div.w-radio，点文字、点父级都没用**（2026-09-21 实跑定位「为什么没选上」）：
    - 结构：div.article-write-article-cover_normal-option > div.w-radio + span.…-option-text。
      **选中态就是那个 16×16 圆圈的 class 里有没有 w-radio_checked**。点 span（文字）或点父 div 都不会
      切换（返回 clicked:true 但 changed:false，纯白点）——必须点 **div.w-radio 圆圈本身**。
    - 回读判据（必须做）：用 query_elements 查
      .article-write-article-cover_normal-option .w-radio.w-radio_checked，再按对应区域文字确认
      「单封面」已选中、「三封面」未选中。
    - **封面有两栏：横版封面 + 竖版封面，其中横版那张是必填的**。横版区带「三封面/单封面」切换，单封面模式下
      横版只留 1 格；竖版封面是**独立一栏**（.article-write-article-cover_vertical，格子约 180×240），
      页面文案是「配置合规、完整的竖版封面有利于推荐」——**实测非必填：竖版空着也能正常发出**（2026-09-21 连发 7 篇都是竖版留空）；想提升推荐可以补，但不要为它卡住发布。
    - 出图比例分开备：**横版槽用 16:9**（1920×1080），**竖版槽用 3:4**（1080×1440）。竖版槽的选图弹层
      只认竖图——素材库里只有 16:9 的图时那一栏弹层是空的（「暂无可用图片」），不是弹层坏了。

29. **发表是两步：底栏「发表」→ 浮层里「确认发表」**（2026-09-21 实跑打通，只差这一击就能发出去）：
    - 点底栏 .w-btn-toolbar 里的「发表」之后，右下会弹出浮层 .widgets-pop，内容首行是「文章预览」，
      右上/底部是**「确认发表」**按钮——**文案是「确认发表」不是「确认发布」**，按「确认发布」去找
      会一直找不到，误判成"点了没反应"。实测第 1 篇就卡在这一步。
    - 旧实测页面里有多个同名「确认发表」，隐藏模板可能只存草稿。用 query_elements 在可见的
      .widgets-pop 中查「确认发表」，核对它属于「文章预览」并且是唯一可见的正确目标，再按当前 ref 点一次。
    - 发出后的判据：URL 变成 /dashboard/contents，且列表里该标题的状态是「已发布」或「审核中」
      （大鱼过审前就是「审核中」，同样算发出）。列表刷新有延迟，第一次没看到先等 5-10s 再看一遍，
      **不要因为没看到就重发**——那会变成重复发布。
    - 单篇完整链路（旧扩展的实测顺序，需在当前云会话核对）：
      主文档标题 type_text → 正文 frame 内 fill_editor(method="insert_text") → 信息来源「无需标注」→
      .edui-for-pic 打开上传层并传授权横版图（进正文+素材库）→ 点 div.w-radio 切单封面 → 封面格选素材库图 →
      发表 → 确认发表 → 列表核验。

30. 封面槽定位修正（**2026-09-22 实测，覆盖第 18 条 e) 的旧说法**）：
    - 横版单封面的可点元素是**可见**的 .article-write-article-cover-cover-item（240×137，在
      .article-write-article-cover_normal-item 里）。点它时桥接回报 clicked:"从正文中选择"，
      随后弹出 .article-material-image-dialog（内容就是刚上传的正文图），选图 → 下一步 → 确定即挂上
      （实测封面区出现约 238 宽的缩略图）。
    - 第 18 条 e) 说的 [class*="cover-item_set"] 是**悬停才显形的 0×0 元素**：relay 的 click 点不到隐藏元素
      （报 not_found 或静默无效）→ 弹层不开 → 单篇判「封面未挂上」白跑（fail-closed，不会带病发表）。
    - 通则：先用 query_elements 确认该槽位可见且宽高有效，再用 hover 或 click 把目标滚入视口。
      遮挡或定位失效时先读取当前布局，再决定是否还有可用目标。
    - 顺序不能颠倒：**先上传正文图（第 19 条）→ 再点封面槽去选它**；封面弹层自己不带上传入口。
`,
  locators: {
    editor: "https://mp.dayu.com/dashboard/article/write",
    contents: "https://mp.dayu.com/dashboard/contents",
    draft: "https://mp.dayu.com/dashboard/draft",
    title: { selector: "input#title" },
    body: { selector: "#ue_editor" },
    bodyFrame: { selector: "iframe#ueditor_0" },
    submit: { selector: ".w-btn-toolbar button.w-btn" },
  },
};

export const CNBLOGS_PACK = {
  id: "cnblogs",
  version: "2026-10-19",
  domains: ["cnblogs.com"],
  prompt: `站点规则（博客园随笔；编辑器地址已公开确认，真实页面控件仍待实站验收）：
15. 只发随笔，不发闪存、博问或新闻。一次任务只发一篇，不改用 MetaWeblog 或其它接口旁路。
16. 账号身份只认页头里指向 https://www.cnblogs.com/<blogApp>/ 的当前博客链接。文章作者、侧栏、正文和推荐博客都不是登录账号。account.cnblogs.com 登录页表示未登录，立即停止。
17. 先打开 https://i.cnblogs.com/posts 读取绑定账号和随笔列表基线。身份、列表或基线读不到就 done(status=blocked)。
18. 编辑器直达 https://i.cnblogs.com/posts/edit 。标题是 placeholder 含「标题」的输入框；正文默认 Markdown，定位 .CodeMirror、.cm-content 或 placeholder 含「正文」的文本框。读不到这些控件就停止，不要猜测选择器。
19. 正文用 fill_editor(method="insert_text") 一次写入完整 Markdown，回读核对换行与缩进。不要塞 innerHTML，不要用 evaluate_js 写入。
20. 「保存为草稿」、自动保存和保存成功都不是发布。最终只点编辑页上的「发布」，且必须取得一次服务端许可。
21. 回执只认 https://i.cnblogs.com/posts 里基线之后新出现的标题、文章 ID 和状态。公开链接 https://www.cnblogs.com/<blogApp>/p/<id>.html 不能单独当回执。结果未知禁止重发。
22. 未登录、验证码、额度或频率限制立即停止并说明原因。`,
  locators: {
    editor: "https://i.cnblogs.com/posts/edit",
    posts: "https://i.cnblogs.com/posts",
    title: { selector: 'input[placeholder*="标题"],textarea[placeholder*="标题"]' },
    body: { selector: '.CodeMirror,.cm-content,textarea[placeholder*="正文"]' },
    publish: { text: "发布" },
    saveDraft: { text: "保存为草稿" },
  },
};


// 以下六个站点包按公开资料与页面结构整理，**真实控件选择器未经实站验收**（发布页均需登录，
// 无法在无凭据环境下取 DOM）。因此一律不给猜测性 selector：入口地址是公开确认的，
// 控件只描述结构与判据，要求现场 read_page 读取，读不到就停——宁可 blocked，不可盲点。
export const XIAOHONGSHU_PACK = {
  id: "xiaohongshu",
  version: "2026-11-06",
  domains: ["xiaohongshu.com"],
  prompt: `站点规则（小红书创作服务平台；入口为公开地址，真实控件仍待实站验收）：
15. 发文只走创作服务平台 https://creator.xiaohongshu.com/publish/publish ，禁止旁路：
    - 创作服务平台与消费端 www.xiaohongshu.com 是不同站页、不同登录态；消费端能刷不代表这里已登录。
    - 打开后若是登录/扫码页，立即 done(status=blocked) 说明未登录，不要输入账号密码、不要扫码。
    - 图文笔记与视频笔记是两条不同的发布流：先确认当前页签是「上传图文」还是「上传视频」。
      任务里出现「视频」（如「发一条视频笔记」「上传视频作品」）就走视频流；没说形态时按图文处理，
      并在结果里说明本次按图文的理由。两条流的页签是并列入口，不要在图文页里找视频上传，
      也不要把图片塞进视频输入框。
16. 标题与正文有硬性字数上限（公开口径，未经实站复核）：标题约 20 字、正文约 1000 字。
    超限会被静默截断或拒绝提交。写入前先压缩到上限内；写入后必须回读实际值，
    与预期不一致就修正再提交，不要带着截断结果点发布，也不要为突破上限反复重试。
17. 图文笔记至少要有一张图才能发布：用 upload_file 走页面自己的上传入口；
    无图状态下不要尝试提交。封面按 3:4 竖版或 1:1；纯白图、纯色图会被平台校验拒绝——
    「传上去了」不等于「封面被接受」，必须回读预览区确认。
18. 话题按页面的话题入口添加（正文中输入 # 后从弹出的建议里选择，或用页面的话题按钮），
    选中后回读：已识别的话题会高亮或在内容中呈现为平台格式 #话题[话题]#；
    仍是普通文字的不算话题。不要手写 #话题[话题]# 这类语法冒充选择，也不要自创话题语法。
19. 提交只点页面上的「发布」，且只点一次。禁止 evaluate_js 合成点击、禁止快捷键提交。
20. 成功判据：toast 一闪而过常常捞不到，不能只凭 toast 判成功。
    唯一可靠回执是创作服务平台的作品管理列表里新出现这一篇（标题 + 状态）。
    结果未知时禁止重发，先回列表核对，再决定 done 还是 blocked。
21. 小红书对新号、高频发布、疑似营销内容的限制比多数图文平台更严。
    出现「操作频繁」「账号异常」「内容违规」类提示立即 done 说明原因，不要换内容重试。
22. 视频笔记：先切到「上传视频」，把视频文件注入该页自己的上传控件：
    - 用 query_elements(visibleOnly=false) 核对当前上传区的 input[type=file]，按该 ref 用 upload_file
      传本任务授权的视频素材 UUID（如 .mp4/.mov），一次只传一个视频文件。没有授权视频时 done(status=blocked)，说明缺少视频文件，
      不要用图片冒充视频、不要改用图文流发布。
    - 视频格式与时长/大小上限以页面上出现的提示为准（公开口径约 20 分钟、特定体积内）；
      页面明确报「格式不支持」「时长超限」「体积超限」时停止并把原文写进结果，不要转码或换文件重试。
    - 注入成功只代表文件已交给页面：之后必须反复 wait_for/read_page 直到页面自己显示上传完成
      （进度条走完、出现视频封面帧/预览、或出现可填写的标题正文区）。进度没走完、仍在转码、
      或出现失败提示时禁止点发布。
23. 视频笔记的封面由平台从视频里取帧，另有「更换封面」入口；任务没要求指定封面时不要改，
    更不要把图片注进视频上传控件。标题、正文、话题规则与图文一致（见 16、18、19）。
24. 视频笔记的回执与图文一致（见 20）：只认作品管理列表里新增的这一条（标题 + 状态 + 形态）。
    提交后看到「发布成功」也只算候选，结果未知时禁止重发。`,
  locators: {
    // 只登记公开确认的地址；控件选择器未经验收，按 read_page 现场读取
    editor: "https://creator.xiaohongshu.com/publish/publish",
    articleManage: "https://creator.xiaohongshu.com/new/note-manager",
  },
};

export const ZHIHU_PACK = {
  id: "zhihu",
  version: "2026-10-30",
  domains: ["zhihu.com"],
  prompt: `站点规则（知乎专栏；写作页地址公开确认，真实控件仍待实站验收）：
15. 发文章走写作页 https://zhuanlan.zhihu.com/write ，禁止旁路：
    - 专栏是长文，本规则只覆盖专栏文章；「想法」是短内容，不是同一套流程。
    - zhuanlan.zhihu.com 与 www.zhihu.com 是不同站页；首页登录不代表专栏已登录。
      打开后落登录页立即 done(status=blocked)。
16. 标题与正文分开写入，正文是富文本不是 Markdown：
    - 标题是独立输入框，写完回读。
    - 正文禁止写 ## / ** / 三反引号 这类语法，会被当普通文字原样显示。
    - 整篇一次性写入，写完回读段落数与字数；不要逐段回车硬敲。
17. 话题是必填项：发布前至少添加一个话题，缺话题提交不会成功。
    按页面上的话题选择器添加，并回读「已选话题」列表非空才算添加成功；
    输入框里出现的搜索建议不算已选。
18. 提交只点「发布」一次；禁止 evaluate_js 合成点击与快捷键提交。
19. 回执只认专栏文章列表里新出现的一篇，或跳转后的正式链接 zhuanlan.zhihu.com/p/<数字ID>。
    成功提示、编辑页被清空都不算已发布。
20. 结果未知禁止重发：先回知乎创作中心或专栏列表核对。
21. 人机验证、登录过期、内容违规提示出现即 done 说明原因，不要反复试发。`,
  locators: {
    editor: "https://zhuanlan.zhihu.com/write",
    creator: "https://www.zhihu.com/creator",
  },
};

export const JIANSHU_PACK = {
  id: "jianshu",
  version: "2026-10-30",
  domains: ["jianshu.com"],
  prompt: `站点规则（简书；写作页地址公开确认，真实控件仍待实站验收）：
15. 发文走 https://www.jianshu.com/writer ，禁止旁路。
    未登录会跳登录页；落到登录页立即 done(status=blocked)，不要输入账号密码。
16. 编辑器是左目录/右正文的 Markdown 布局：标题与正文分别写入。
    正文支持 Markdown，整篇一次性写入后回读段落与缩进；不要用 evaluate_js 写 innerHTML。
17. 发布前需要选择「文集」。账号只有一个文集时通常自动选中；
    有多个文集时必须显式选择，未选文集提交会失败——先回读当前文集名再提交。
18. 提交只点「发布」一次。发布后若进入发布设置（标签、文集等），按页面真实必填项填写，不猜字段。
19. 回执只认正式文章链接 www.jianshu.com/p/<短ID>，或「我的主页 → 文章」列表里新出现的一篇。
    保存草稿不算发表。
20. 结果未知禁止重发，先回主页列表核对。`,
  locators: {
    editor: "https://www.jianshu.com/writer",
  },
};

export const MAIMAI_PACK = {
  id: "maimai",
  version: "2026-11-03",
  domains: ["maimai.cn"],
  prompt: `站点规则（脉脉；真实控件仍待实站验收）：
15. 根据用户指定的动态/帖子或专栏内容类型，先读取页面并寻找对应入口；
    不推测入口、标题栏、正文控件或必填项。找不到所需入口或控件时停止，不改用其他类型发布。
    发布身份可能为实名或花名/社区身份；按用户指定和页面实际身份操作，无法确认时停止，不擅自切换身份。
16. 未登录，或出现实名认证、账号等级或其他平台权限拦截时立即 done(status=blocked)，不可绕过或反复重试。
17. 按页面实际字段填写内容；正文写入后回读，禁止 evaluate_js 合成输入与点击。
18. 提交前先读取当前发布身份对应的作品列表建立基线；未取得基线或无法识别所需控件时停止。
    提交只点一次。回执只认当前发布身份对应的作品列表中新出现、能与本次内容匹配的作品；成功提示或草稿不算。
19. 结果未知禁止重发，先回当前发布身份对应的作品列表核对；证据不足时如实报告，不能当作已发布。`,
  locators: {},
};

export const JIKE_PACK = {
  id: "jike",
  version: "2026-10-30",
  domains: ["okjike.com"],
  prompt: `站点规则（即刻；真实控件仍待实站验收）：
15. 即刻是短动态社区（Web 端 web.okjike.com）：
    发帖入口在首页或圈子内的发布按钮，不要去找「新建文章」——即刻没有长文专栏流程。
    没有独立标题栏，正文即内容，字数上限远小于长文平台。
16. 未登录立即 done(status=blocked)。
17. 正文一次性写入后回读；禁止 evaluate_js 合成输入与点击。
18. 提交只点一次。回执只认本人主页动态列表新出现的一条，成功提示不算。
19. 结果未知禁止重发，先回本人主页核对。`,
  locators: {},
};

export const DEVTO_PACK = {
  id: "devto",
  version: "2026-10-30",
  domains: ["dev.to"],
  prompt: `站点规则（dev.to；真实控件仍待实站验收）：
15. 发文走 https://dev.to/new ，正文是标准 Markdown：
    标题是单独输入框；正文支持完整 Markdown（标题、列表、代码围栏、图片）。
    这是英文技术社区，界面与提示全英文，不要因为看到英文就判断成异常页面或走错站。
16. 发布前至少需要一个 tag：没有 tag 时「Publish」不生效。
    标签是英文小写词组，按页面输入框添加并回读已选标签。
17. 提交只点一次「Publish」；禁止 evaluate_js 合成点击。
18. 「Save draft」只保存草稿，不算发表。
19. 回执只认正式文章链接 https://dev.to/<用户名>/<slug>，或 dashboard 列表中新出现的一篇。
20. 结果未知禁止重发，先回 https://dev.to/dashboard 核对。`,
  locators: {
    editor: "https://dev.to/new",
    dashboard: "https://dev.to/dashboard",
  },
};

export const BUILTIN_PACKS = [DOUYIN_PACK, TOUTIAO_PACK, CSDN_PACK, WEIBO_PACK, MEDIUM_PACK, BAIJIAHAO_PACK, JUEJIN_PACK, DAYU_PACK, BILIBILI_PACK, CNBLOGS_PACK,
  XIAOHONGSHU_PACK, ZHIHU_PACK, JIANSHU_PACK, MAIMAI_PACK, JIKE_PACK, DEVTO_PACK];
