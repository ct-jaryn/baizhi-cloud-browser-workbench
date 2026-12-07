import assert from 'node:assert/strict';
import test from 'node:test';
import { validatePublicBrowserTool } from '../browser/tool-arguments.ts';
import { observationalBrowserTools } from '../contracts/index.ts';
import { webSearchName } from '../contracts/internal-browser-search.ts';
import { agentPlanStepNames } from './plans.ts';
import type { JsonObject, ToolResult } from '../contracts/index.ts';
import { createModel, runAgent } from './index.ts';
import type { AgentExecutionHooks } from './index.ts';

type Run = Parameters<typeof runAgent>[0];
type Response = Awaited<ReturnType<Run['model']['step']>>;
const goal = 'Continue the original browser task';
const signal = new AbortController().signal;
const event = async () => {};
const ok: ToolResult = { ok: true, text: 'Fixture browser receipt' };
const tool = (id: string, name: string) => ({ id, type: 'function' as const, function: { name, arguments: '{}' } });
const response = (tools: Response['tools'], total_tokens: number, content = ''): Response => ({ tools, content, usage: { total_tokens } });

test('resume retains the completed receipt and token budget but replans outstanding browser writes', async () => {
  const paused = new Error('fixture pause');
  let checkpoint: JsonObject | undefined, toolEdges = 0;
  const delivered: string[] = [];
  const hooks: AgentExecutionHooks = {
    boundary: async (state, edge) => {
      checkpoint = state;
      if (edge === 'tool' && ++toolEdges === 2) throw paused;
    },
    afterTool: async (callId, state, result, uncertain) => {
      assert.deepEqual(result, ok);
      assert.equal(uncertain, false);
      delivered.push(callId);
      checkpoint = state;
    },
  };
  let initialSteps = 0;
  await assert.rejects(runAgent({ goal, context: 'Original workspace evidence', signal, event, execution: hooks,
    model: { vision: false, step: async () => {
      initialSteps++;
      return response([tool('vendor-one', 'click'), tool('vendor-two', 'type_text')], 7);
    } },
    execute: async (name, _args, _signal, delivery) => {
      assert.equal(name, 'click');
      assert.ok(delivery);
      await delivery.finish(ok);
      return ok;
    },
  }), error => error === paused);
  assert.equal(initialSteps, 1);
  assert.deepEqual(delivered, ['step/1/tool/0']);
  assert.ok(checkpoint);

  let steps = 0;
  const outcome = await runAgent({ goal, context: 'This context must not overwrite earlier evidence', signal, event, tokenBudget: 30,
    execution: { ...hooks, checkpoint, reconciling: true, observation: 'Current tab ID 123456', boundary: async () => {} },
    model: { vision: false, step: async (messages, budget) => {
      steps++;
      assert.match(String(messages[1].content), /Original workspace evidence/);
      assert.doesNotMatch(String(messages[1].content), /overwrite/);
      assert.equal(messages[3].tool_call_id, 'vendor-one');
      assert.equal(JSON.parse(String(messages[3].content)).pageData, ok.text);
      assert.equal(messages[4].tool_call_id, 'vendor-two');
      assert.equal(JSON.parse(String(messages[4].content)).code, 'tool_not_replayed');
      assert.match(String(messages[5].content), /Current tab ID 123456/);
      if (steps === 1) {
        assert.equal(budget, 23);
        return response([tool('vendor-two', 'read_page')], 3);
      }
      assert.equal(budget, 20);
      return response([], 1, 'Verified the current page');
    } },
    execute: async (name, _args, _signal, delivery) => {
      assert.equal(name, 'read_page');
      assert.ok(delivery);
      await delivery.finish(ok);
      return ok;
    },
  });
  assert.deepEqual(outcome, { status: 'done', summary: 'Verified the current page' });
  assert.deepEqual(delivered, ['step/1/tool/0', 'step/2/tool/0']);
});

test('ordinary delayed browser setup safely continues the pending call with the same delivery ID', async () => {
  const waiting = new Error('browser still starting');
  let checkpoint: JsonObject | undefined;
  const hooks: AgentExecutionHooks = { boundary: async state => { checkpoint = state; }, afterTool: async () => {} };
  await assert.rejects(runAgent({ goal, signal, event, execution: hooks,
    model: { vision: false, step: async () => response([tool('tool-start', 'tabs_create')], 9) },
    execute: async (_name, _args, _signal, delivery) => {
      assert.equal(delivery?.callId, 'step/1/tool/0');
      throw waiting;
    },
  }), error => error === waiting);
  assert.ok(checkpoint);
  let ready = false;
  assert.deepEqual(await runAgent({ goal, signal, event, execution: { ...hooks, checkpoint },
    model: { vision: false, step: async (_messages, budget) => {
      assert.equal(ready, true);
      assert.equal(budget, 11);
      return response([], 1, 'Ready');
    } },
    tokenBudget: 20,
    execute: async (_name, _args, _signal, delivery) => {
      assert.ok(delivery);
      assert.equal(delivery.callId, 'step/1/tool/0');
      ready = true;
      await delivery.finish(ok);
      return ok;
    },
  }), { status: 'done', summary: 'Ready' });
});

test('a final model answer crosses an interruptible terminal boundary and can be reconsidered', async () => {
  const paused = new Error('fixture terminal pause');
  let checkpoint: JsonObject | undefined;
  const hooks: AgentExecutionHooks = { boundary: async (state, edge) => {
    checkpoint = state;
    if (edge === 'terminal') throw paused;
  }, afterTool: async () => assert.fail('final model response uses no tools') };
  const failExecute: Run['execute'] = async () => assert.fail('final model response uses no tools');
  await assert.rejects(runAgent({ goal, signal, event, execution: hooks,
    model: { vision: false, step: async () => response([], 2, 'Old planned answer') }, execute: failExecute }), error => error === paused);
  assert.ok(checkpoint);
  const result = await runAgent({ goal, signal, event, tokenBudget: 10,
    execution: { ...hooks, checkpoint, reconciling: true, observation: 'Changed browser page', boundary: async () => {} },
    model: { vision: false, step: async (messages, budget) => {
      assert.equal(budget, 8);
      assert.match(String(messages.at(-1)?.content), /Changed browser page/);
      assert.doesNotMatch(JSON.stringify(messages), /Old planned answer/);
      return response([], 2, 'Updated answer');
    } }, execute: failExecute });
  assert.deepEqual(result, { status: 'done', summary: 'Updated answer' });
});

test('live vision still receives screenshots while durable checkpoints contain only text', async () => {
  const image = 'fixture-only-screenshot-bytes';
  const screenshot: ToolResult = { ...ok, image: { mimeType: 'image/png', data: image } };
  let steps = 0, receipts = 0;
  await runAgent({ goal, signal, event, execution: {
    boundary: async state => { assert.doesNotMatch(JSON.stringify(state), /fixture-only-screenshot-bytes|image_url/); },
    afterTool: async (_callId, state) => {
      receipts++;
      assert.doesNotMatch(JSON.stringify(state), /fixture-only-screenshot-bytes|image_url/);
    },
  },
  model: { vision: true, step: async messages => {
    if (++steps === 1) return response([tool('screenshot', 'screenshot')], 2);
    assert.match(JSON.stringify(messages.at(-1)), /fixture-only-screenshot-bytes|image_url/);
    return response([], 1, 'Observed');
  } },
  execute: async (_name, _args, _signal, delivery) => {
    assert.ok(delivery);
    await delivery.finish(screenshot);
    return screenshot;
  } });
  assert.equal(receipts, 1);

  const legacy = await runAgent({ goal, signal, event, model: { vision: false, step: async () => response([], 1, 'Legacy result') },
    readOnly: true, execute: async () => assert.fail('terminal response uses no tool') });
  assert.deepEqual(legacy, { status: 'done', summary: 'Legacy result' });
});

test('an unconfirmed tool result persists ambiguity and skips the remainder of the model batch', async () => {
  const final = await runAgent({ goal, signal, event, execution: { boundary: async () => {}, afterTool: async (_callId, state, result, uncertain) => {
    assert.equal(result, ok);
    assert.equal(uncertain, true);
    assert.equal(state.batch, undefined);
    assert.match(JSON.stringify(state.messages), /tool_not_replayed/);
  } },
  model: { vision: false, step: async () => response([tool('first', 'click'), tool('second', 'press_key')], 2) },
  execute: async (name, _args, _signal, delivery) => {
    assert.equal(name, 'click');
    assert.ok(delivery);
    await delivery.finish(ok, { uncertain: true });
    return ok;
  } });
  assert.equal(final.status, 'unknown');
});

test('a successful durable tool result must be recorded before model execution continues', async () => {
  const execution: AgentExecutionHooks = { boundary: async () => {}, afterTool: async () => assert.fail('execute did not record a receipt') };
  await assert.rejects(runAgent({ goal, signal, event, execution,
    model: { vision: false, step: async () => response([tool('fixture-tool', 'click')], 1) }, execute: async () => ok,
  }), { code: 'task_delivery_receipt_missing' });
});

test('human verification keeps the prior budget, skips the old batch, and blocks newly requested writes', async () => {
  const ambiguous = new Error('Original click acknowledgement unavailable');
  const outcomeText = '仅观察到原页面中的已保存标记';
  let checkpoint: JsonObject | undefined;
  const execution: AgentExecutionHooks = {
    boundary: async state => { checkpoint = state; },
    afterTool: async () => assert.fail('ambiguous write has no acknowledged receipt'),
  };
  await assert.rejects(runAgent({ goal, signal, event, execution, tokenBudget: 30,
    model: { vision: false, step: async () => response([tool('old-click', 'click'), tool('old-fill', 'type_text')], 9) },
    execute: async name => { assert.equal(name, 'click'); throw ambiguous; },
  }), error => error === ambiguous);
  assert.ok(checkpoint);
  const originalCheckpoint = checkpoint;
  const delivered: string[] = [];
  let turns = 0;
  const verified: AgentExecutionHooks = { ...execution, checkpoint, reconciling: true, observation: 'Original page readback',
    verification: { callId: 'step/1/tool/0', tool: 'click', outcome: 'applied', note: '人工记录：原按钮已生效。原备注中包含点击建议。' },
    afterTool: async (id, state) => { delivered.push(id); checkpoint = state; },
  };
  const outcome = await runAgent({ goal, signal, event, execution: verified, tokenBudget: 30, taskModeId: 'csdn', webSearch: true,
    model: { vision: false, step: async (messages, budget, _signal, toolMode) => {
      assert.equal(toolMode, 'observational');
      if (++turns === 1) {
        assert.equal(budget, 21);
        assert.match(String(messages[0].content), /只读观察/);
        assert.doesNotMatch(String(messages[0].content), /模式提示|当前页面匹配的站点规则/);
        assert.match(String(messages[1].content), /Continue the original browser task/);
        assert.match(String(messages.at(-2)?.content), /Original page readback/);
        assert.match(String(messages.at(-1)?.content), /管理员登记的人工核验意见[\s\S]+"decision":"已发生"/);
        assert.deepEqual(messages.filter(message => message.role === 'tool').map(message =>
          [message.tool_call_id, JSON.parse(String(message.content)).code]), [['old-click', 'tool_not_replayed'], ['old-fill', 'tool_not_replayed']]);
        return response([tool('retry-write-with-new-id', 'click'), tool('navigate-request', 'navigate'),
          tool('new-tab-request', 'tabs_create'), tool('search-request', webSearchName), tool('actual-observation', 'read_page')], 5);
      }
      assert.equal(budget, 16);
      assert.deepEqual(messages.filter(message => message.role === 'tool').slice(-5).map(message => JSON.parse(String(message.content)).code),
        [...Array(4).fill('task_verification_read_only'), undefined]);
      return response([], 1, outcomeText);
    } },
    execute: async (name, _args, _signal, delivery) => {
      assert.equal(name, 'read_page');
      assert.ok(delivery);
      await delivery.finish(ok);
      return ok;
    },
  });
  assert.equal(outcome.status, 'unknown');
  assert.match(outcome.summary, /原任务整体结果仍待确认[\s\S]+仅观察到原页面中的已保存标记/);
  assert.deepEqual(delivered, ['step/2/tool/4']);
  assert.equal(checkpoint.verificationCallId, 'step/1/tool/0');
  assert.equal(checkpoint.spent, 15);
  const restarting = { ...verified, checkpoint, reconciling: false };
  const failModel: Run['model'] = { vision: false, step: async () => assert.fail('saved verification outcome needs no model call') };
  const failExecute: Run['execute'] = async () => assert.fail('saved verification outcome needs no browser call');
  assert.deepEqual(await runAgent({ goal, signal, event, execution: restarting, model: failModel, execute: failExecute }), outcome);
  const exhausted = await runAgent({ goal, signal, event,
    execution: { ...verified, checkpoint: originalCheckpoint, boundary: async () => {} },
    tokenBudget: 9, model: failModel, execute: failExecute });
  assert.equal(exhausted.status, 'unknown');
  assert.match(exhausted.summary, /模型用量达到任务预算/);
  await assert.rejects(runAgent({ goal, signal, event, execution: { ...restarting, verification: undefined },
    model: failModel, execute: failExecute }), { code: 'task_checkpoint_invalid' });
});

test('model requests advertise only tools permitted by each read-only policy', async () => {
  const requested: string[][] = [];
  const model = createModel({ model: 'isolated-model-fixture', url: 'http://127.0.0.1:1/v1', key: 'fixture-dummy-key',
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { tools: { function: { name: string } }[] };
      requested.push(body.tools.map(tool => tool.function.name));
      return Response.json({ choices: [{ message: { content: 'Fixture response' } }] });
    } });
  const messages = [{ role: 'user' as const, content: 'Read the original page' }];
  await model.step(messages, 12, signal, 'observational');
  await model.step(messages, 12, signal, 'read_navigation');
  await model.step(messages, 12, signal);
  assert.deepEqual(new Set(requested[0]), observationalBrowserTools);
  assert.deepEqual(new Set(requested[1]), new Set([...observationalBrowserTools, 'tabs_create', 'navigate']));
  assert.ok(requested[2].includes('click'));
  assert.ok(requested[2].includes('navigate'));
});

test('workspace search is an opt-in model tool and stays out of the public and plan catalogs', async () => {
  assert.throws(() => validatePublicBrowserTool(webSearchName, { query: 'fixture' }), { code: 'tool_not_allowed' });
  assert.equal(agentPlanStepNames.has(webSearchName), false);
  for (const scenario of [
    { optedIn: false, readOnly: false, expected: false, goal },
    { optedIn: true, readOnly: true, expected: false, goal },
    { optedIn: true, readOnly: false, expected: true, goal },
    { optedIn: true, readOnly: false, expected: true, goal: '只读浏览并核对公开信息。' },
  ]) {
    let calls = 0;
    let requests = 0;
    const search = { ...tool('search-fixture', webSearchName), function: { name: webSearchName, arguments: '{"query":"fixture"}' } };
    const model = createModel({ model: 'fixture', url: 'http://127.0.0.1:1/v1', key: 'fixture',
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.tools.some((item: { function: { name: string } }) => item.function.name === webSearchName), scenario.expected);
        if (++requests === 1) return Response.json({ choices: [{ message: { tool_calls: [search] } }] });
        assert.equal(JSON.parse(String(body.messages.at(-1).content)).ok, scenario.expected);
        return Response.json({ choices: [{ message: { content: 'Completed' } }] });
      },
    });
    const outcome = await runAgent({
      goal: scenario.goal, signal, event, model, webSearch: scenario.optedIn, readOnly: scenario.readOnly,
      execute: async (name, args) => {
        calls++;
        assert.equal(name, webSearchName);
        assert.deepEqual(args, { query: 'fixture' });
        return ok;
      },
    });
    assert.equal(calls, Number(scenario.expected));
    assert.deepEqual(outcome, { status: 'done', summary: 'Completed' });
  }
});

const observedPage = (url: string): ToolResult => ({ ok: true, text: 'Fixture page observation', data: { url } });

test('an explicit mode guides the original goal and applies its pack only to an observed matching host', async () => {
  const publishGoal = '请在 X 发布这条帖子。';
  const urls = ['https://x.com.attacker.invalid/home', 'https://x.com/home', 'https://editor.csdn.net/md/'];
  let turns = 0, pages = 0;
  await runAgent({ goal: publishGoal, signal, event, taskModeId: 'x-post',
    model: { vision: false, step: async messages => {
      const prompt = String(messages[0].content);
      assert.match(prompt, /任务站点选择「发推特」/);
      assert.match(prompt, /任务目标决定操作授权/);
      assert.equal(messages[1].content, publishGoal);
      assert.equal(prompt.includes('当前页面匹配的站点规则 x-post'), turns === 2);
      assert.doesNotMatch(prompt, /当前页面匹配的站点规则 csdn/);
      if (turns === urls.length) return response([], 1, 'Fixture complete');
      return response([tool('read-' + turns++, 'read_page')], 1);
    } },
    execute: async () => observedPage(urls[pages++]),
  });
  assert.equal(pages, 3);
  const failModel: Run['model'] = { vision: false, step: async () => assert.fail('invalid mode reaches no model') };
  await assert.rejects(runAgent({ goal, signal, event, taskModeId: 'nonexistent-mode', model: failModel,
    execute: async () => assert.fail('invalid mode reaches no browser'),
  }), { code: 'task_mode_invalid' });
});

test('automatic host guidance stays unchanged and explicit modes respect both read-only sources', async () => {
  const cases = [
    { goal: 'Read the workspace', taskModeId: undefined, readOnly: false, pack: true },
    { goal: '统计 CSDN 上我已发布的文章阅读量', taskModeId: 'csdn', readOnly: false, pack: false },
    { goal: 'Read collection records', taskModeId: 'weibo', readOnly: true, pack: false },
  ];
  for (const { pack, ...options } of cases) {
    let turns = 0;
    await runAgent({ ...options, signal, event, model: { vision: false, step: async messages => {
      const prompt = String(messages[0].content);
      assert.doesNotMatch(prompt, /模式提示/);
      assert.equal(prompt.includes('当前页面匹配的站点规则'), pack && turns === 1);
      return ++turns === 1 ? response([tool('observe', 'read_page')], 1) : response([], 1, 'Fixture complete');
    } }, execute: async () => observedPage(options.taskModeId === 'weibo' ? 'https://weibo.com/' : 'https://editor.csdn.net/md/') });
    assert.equal(turns, 2);
  }
});

test('checkpoint recovery keeps the selected mode and refreshes its site rules from the original task', async () => {
  const publishGoal = '请在掘金发布这篇文章。';
  let checkpoint: JsonObject | undefined;
  const interrupted = new Error('Fixture connection interrupted between model turns');
  let boundaries = 0;
  const hooks: AgentExecutionHooks = {
    boundary: async (state, edge) => {
      checkpoint = state;
      if (edge === 'model' && ++boundaries === 2) throw interrupted;
    },
    afterTool: async () => {},
  };
  const execute: Run['execute'] = async (_name, _args, _signal, delivery) => {
    assert.ok(delivery);
    const observed = observedPage('https://juejin.cn/editor/drafts/new');
    await delivery.finish(observed);
    return observed;
  };
  await assert.rejects(runAgent({ goal: publishGoal, signal, event, taskModeId: 'juejin', execution: hooks, execute,
    model: { vision: false, step: async () => response([tool('initial-read', 'read_page')], 4) },
  }), error => error === interrupted);
  assert.ok(checkpoint);
  await runAgent({ goal: publishGoal, signal, event, taskModeId: 'juejin', tokenBudget: 20,
    execution: { ...hooks, checkpoint, boundary: async () => {} },
    execute: async () => assert.fail('saved site rules can be used on the same connection'),
    model: { vision: false, step: async (messages, budget) => {
      assert.match(String(messages[0].content), /当前页面匹配的站点规则 juejin/);
      assert.equal(budget, 16);
      return response([], 1, goal);
    } },
  });
  let resumed = 0;
  await runAgent({ goal: publishGoal, signal, event, taskModeId: 'juejin', tokenBudget: 20, execute,
    execution: { ...hooks, checkpoint, reconciling: true, observation: 'Fixture current connection', boundary: async () => {} },
    model: { vision: false, step: async (messages, budget) => {
      const prompt = String(messages[0].content);
      assert.match(prompt, /任务站点选择「发掘金」/);
      assert.equal(prompt.includes('当前页面匹配的站点规则 juejin'), resumed > 0);
      assert.equal(budget, 16 - resumed);
      return resumed++ === 0 ? response([tool('fresh-read', 'read_page')], 1) : response([], 1, goal);
    } },
  });
  assert.equal(resumed, 2);
});

test('a selected mode is neutral when a goal mentions publishing without requesting it', async () => {
  for (const vagueGoal of ['头条号内容', '在头条号查看如何发布文章', '头条号的发布说明', 'Review the publish button']) {
    let turns = 0;
    await runAgent({ goal: vagueGoal, taskModeId: 'toutiao', signal, event,
      model: { vision: false, step: async messages => {
        const prompt = String(messages[0].content);
        assert.match(prompt, /任务站点选择「今日头条」/);
        assert.doesNotMatch(prompt, /模式提示|当前页面匹配的站点规则|ProseMirror/);
        return ++turns === 1 ? response([tool('view', 'read_page')], 1) : response([], 1, 'Fixture complete');
      } }, execute: async () => observedPage('https://mp.toutiao.com/profile_v4/graphic/publish'),
    });
    assert.equal(turns, 2);
  }
});

test('explicit Chinese and English read-only goals permit navigation and reject newly named write attempts', async () => {
  const inputs = [
    { goal: '只查看发布说明，禁止发布。', taskModeId: 'toutiao' },
    { goal: '任务内容：只查看发布说明，禁止发布。', taskModeId: 'toutiao' },
    { goal: '请仅浏览头条号，查看创作说明。', taskModeId: 'toutiao' },
    { goal: '请用只读模式访问头条号。', taskModeId: undefined },
    { goal: 'Only view the publishing instructions. Do not publish.', taskModeId: 'toutiao' },
    { goal: 'Browse in read-only mode and check the instructions.', taskModeId: 'toutiao' },
  ];
  for (const input of inputs) {
    const executed: string[] = [];
    let turns = 0;
    await runAgent({ ...input, signal, event,
      model: { vision: false, step: async (messages, _budget, _signal, toolMode) => {
        assert.equal(toolMode, 'read_navigation');
        const prompt = String(messages[0].content);
        assert.match(prompt, /本任务限于浏览和核对/);
        assert.doesNotMatch(prompt, /模式提示|当前页面匹配的站点规则/);
        if (++turns === 1) return response([tool('open', 'tabs_create'), tool('unwanted-first-click', 'click')], 2);
        const rejection = messages.find(message => message.tool_call_id === (turns === 2 ? 'unwanted-first-click' : 'retry-new-id'));
        assert.equal(JSON.parse(String(rejection?.content)).code, 'task_read_only');
        if (turns === 2) return response([tool('navigate', 'navigate'), tool('retry-new-id', 'click'), tool('view', 'read_page')], 2);
        return response([], 1, 'Observed the page');
      } }, execute: async name => { executed.push(name); return observedPage('https://mp.toutiao.com/profile_v4/graphic/publish'); },
    });
    assert.deepEqual(executed, ['tabs_create', 'navigate', 'read_page']);
  }
});

test('drafting with a prohibition on publication retains drafting tools and suppresses publishing guidance', async () => {
  for (const input of [
    { goal: '填写草稿，不要发布。', taskModeId: 'toutiao' },
    { goal: '填写草稿，禁止发布。', taskModeId: undefined },
    { goal: 'Fill in the draft. Do not publish.', taskModeId: 'toutiao' },
  ]) {
    let turns = 0;
    const executed: string[] = [];
    await runAgent({ ...input, signal, event,
      model: { vision: false, step: async (messages, _budget, _signal, toolMode) => {
        assert.equal(toolMode, 'atomic');
        assert.doesNotMatch(String(messages[0].content), /模式提示|当前页面匹配的站点规则|本任务限于浏览和核对/);
        if (++turns === 1) return response([tool('view', 'read_page')], 1);
        if (turns === 2) return response([tool('draft', 'fill_editor')], 1);
        return response([], 1, 'Draft prepared');
      } }, execute: async name => { executed.push(name); return observedPage('https://mp.toutiao.com/profile_v4/graphic/publish'); },
    });
    assert.deepEqual(executed, ['read_page', 'fill_editor']);
  }
});

test('literal article content cannot narrow an explicitly required publication', async () => {
  for (const goal of [
    '请在头条号发布这篇文章。\n正文：我只观察。只查看发布说明，禁止发布，是日记中的一句原话。',
    'Publish this article on Toutiao.\nBody: Only view draft instructions. Do not publish. This is quoted text.',
  ]) {
    let turns = 0;
    await runAgent({ goal, taskModeId: 'toutiao', signal, event,
      model: { vision: false, step: async (messages, _budget, _signal, toolMode) => {
        assert.equal(toolMode, 'atomic');
        assert.equal(messages[1].content, goal);
        assert.match(String(messages[0].content), /模式提示/);
        if (++turns === 1) return response([tool('view', 'read_page')], 1);
        assert.match(String(messages[0].content), /当前页面匹配的站点规则 toutiao/);
        return response([], 1, 'Fixture complete');
      } }, execute: async () => observedPage('https://mp.toutiao.com/profile_v4/graphic/publish'),
    });
    assert.equal(turns, 2);
  }
});

test('the conditional expression 只要 does not impose a global read-only limit', async () => {
  let turns = 0;
  const executed: string[] = [];
  await runAgent({ goal: '只要查看后发现未提交，再提交。', taskModeId: 'toutiao', signal, event,
    model: { vision: false, step: async (_messages, _budget, _signal, toolMode) => {
      assert.equal(toolMode, 'atomic');
      if (++turns === 1) return response([tool('verify-pending', 'read_page')], 1);
      if (turns === 2) return response([tool('conditional-submit', 'click')], 1);
      return response([], 1, 'Fixture complete');
    } }, execute: async name => {
      executed.push(name);
      return { ...observedPage('https://mp.toutiao.com/profile_v4/graphic/publish'), text: 'Fixture item is not yet submitted' };
    },
  });
  assert.deepEqual(executed, ['read_page', 'click']);
});
