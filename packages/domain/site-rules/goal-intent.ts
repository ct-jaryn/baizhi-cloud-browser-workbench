const payloadLabel = /(?<!任务|目标|操作|执行|要求)(?:正文|文案|内容|标题)[ \t]*[:：]|\b(?<!task\s|goal\s|instruction\s)(?:body|post text|draft text|text|caption|content)[ \t]*[:：]/iu;
const startDirectiveZh = String.raw`(?:^|[，。；;！!\n])\s*(?:(?:任务目标|任务内容|操作要求|要求|约束)\s*[:：]\s*)?(?:(?:请|本次(?:任务)?|本轮|全程|帮我|为我)\s*){0,4}`;
const observeOnlyZh = new RegExp(startDirectiveZh + String.raw`(?:(?:(?:在|用)[^，。；\r\n:：]{1,24}?)?(?:只(?:需)?|仅(?:限|需)?)\s*(?:查看|浏览|阅读|看|查询|检查|读取|观察|核对|访问|搜索|采集|统计)|(?:(?:保持|用|以|采用|使用)\s*)?只读|(?:不作|不做|禁止|不得)\s*(?:任何)?\s*(?:更改|修改|写入))`, 'u');
const startDirectiveEn = String.raw`(?:^|[.,;!\n])\s*(?:(?:task|goal|instructions|requirements)\s*:\s*)?(?:(?:please|now|then|next|finally)\s+){0,4}`;
const observeEn = String.raw`(?:view|read|browse|inspect|check|look|visit|observe|review|list|search|navigate)`;
const onlyEn = String.raw`(?:read[\s-]+only|observation[\s-]+only)`;
const withoutChangesEn = String.raw`without\s+(?:(?:making\s+)?(?:any\s+)?(?:changes|edits|modifications)|(?:changing|modifying|writing)\s+anything)`;
const observeOnlyEn = new RegExp(startDirectiveEn + String.raw`(?:(?:only|just)\s+` + observeEn + '|' + observeEn +
  String.raw`(?:\s+(?:this|that|it))?\s+only|` + observeEn + String.raw`\s+in\s+(?:a\s+)?` + onlyEn +
  String.raw`|(?:(?:use|stay|remain|strictly|keep\s+it|be)\s+(?:a\s+)?)?` + onlyEn +
  '|' + observeEn + String.raw`\b[^,;.!?\r\n]{0,80}?\s+` + withoutChangesEn + '|' + withoutChangesEn +
  String.raw`|no\s+(?:changes|edits|writes|modifications)|(?:do\s+not|don['’]t|never)\s+make\s+(?:any\s+)?(?:changes|edits|modifications))\b`, 'iu');

const prohibitedZh = /(?:禁止|严禁|不要|不得|请勿|切勿|不允许|不应|不能|无需|不用|不)(?:\s*(?:再|自动|直接|实际|最终|先|对外|公开|进行|任何)){0,4}\s*(?:发布|发表|发文|发帖|发推|投稿|提交|发送|转发|分享|点赞|评论|关注|回复|删除|上传|生成|下单|购买|支付|改动|修改|填写|编辑|点击|保存)/u;
const prohibitedEn = /\b(?:do\s+not|don['’]t|never|must\s+not|no|without)(?:\s+(?:actually|automatically|publicly|directly|any)){0,4}\s+(?:publish(?:ing)?|post(?:ing)?|submit(?:ting)?|send(?:ing)?|comment(?:ing)?|lik(?:e|ing)|shar(?:e|ing)|delet(?:e|ing)|upload(?:ing)?|generat(?:e|ing)|edit(?:ing)?|writ(?:e|ing)|click(?:ing)?|sav(?:e|ing)|pay(?:ing)?|purchas(?:e|ing))\b/iu;

// Only clear action clauses enable a mode's write-oriented guidance. Limits
// in the original goal take precedence over any affirmative clause.
const leadZh = String.raw`^(?:(?:请|帮我|替我|为我|请帮我|先|再|然后|接着|最后|现在|立即|务必|必须|直接|正式)\s*){0,5}`;
const targetZh = String.raw`(?:(?:在|用|把|将)(?:(?!(?:查看|浏览|查询|阅读|了解|研究|如何|是否|怎么|能否|禁止|不要|不得)).){1,36}?)?`;
const referenceZh = String.raw`(?!\s*(?:说明|指南|文档|权限|政策|教程|流程|步骤|细则|规则|记录|历史|情况|数据|入口|页面|按钮|设置|开关|选项|状态))`;
const leadEn = /^(?:(?:please|now|then|next|finally|go\s+ahead\s+and)\s+){0,5}/iu;
const publishZh = new RegExp(leadZh + targetZh + '(?:发布|发表|投稿|发文|发帖|发推|发送|发(?:一|两|几|\\d+)\\s*(?:篇|条)|发(?:动态|笔记|微博|图文|专栏|文章)|发(?:到|在|至))' + referenceZh, 'u');
const interactZh = new RegExp(leadZh + targetZh + '(?:点赞|评论|关注|回复)' + referenceZh, 'u');
const generateZh = new RegExp(leadZh + targetZh + '(?:作曲|按词作曲|生成(?:一|两|几|\\d+)?(?:首|份)?(?:歌|歌曲|音乐)|创作(?:一|两|几|\\d+)?(?:首)?(?:歌|歌曲|音乐))' + referenceZh, 'u');
const publishEn = /^(?:publish|post|submit|send)\s+(?:the|a|an|this|that|my|our|it|one|your)\b/iu;
const interactEn = /^(?:like|comment\s+on|follow|reply\s+to)\s+(?:the|this|that|a|an|my|it|one)\b/iu;
const generateEn = /^(?:generate|compose|create)\s+(?:a|an|one|the|this)\s+(?:song|music|track)\b/iu;

export function browserGoalIntent(goal: string) {
  const payload = payloadLabel.exec(goal);
  const directives = payload ? goal.slice(0, payload.index) : goal;
  const readOnly = observeOnlyZh.test(directives) || observeOnlyEn.test(directives);
  const prohibitsEffects = prohibitedZh.test(directives) || prohibitedEn.test(directives);
  const clauses = directives.split(/[，。！？；,;!?\n]|[.](?:\s+|$)/u).map(clause => clause.trim());
  const includes = (zh: RegExp, en: RegExp) => clauses.some(clause => zh.test(clause) || en.test(clause.replace(leadEn, '')));
  return {
    directives, readOnly, prohibitsEffects,
    publish: includes(publishZh, publishEn),
    interact: includes(interactZh, interactEn),
    generate: includes(generateZh, generateEn),
  };
}
