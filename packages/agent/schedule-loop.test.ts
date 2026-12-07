import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../contracts/index.ts';
import type { JsonObject, ToolResult } from '../contracts/index.ts';
import { runAgent } from './index.ts';
import type { AgentExecutionHooks, AgentScheduleLoop } from './index.ts';
import type { AgentLoopState } from './execution.ts';
import { createModel, estimateModelInput, modelToolContextBytes } from './model.ts';

type Options = Parameters<typeof runAgent>[0];
type Reply = Awaited<ReturnType<Options['model']['step']>>;
const signal = new AbortController().signal;
const goal = '浏览并核对抖音视频';
const first = '7382152099435711815', second = '7382152099435711816';
const video = (id: string) => 'https://www.douyin.com/video/' + id;
const call = (name: string) => ({ id: 'reused-vendor-id', type: 'function' as const, function: { name, arguments: '{}' } });
const loopState = (state: JsonObject) => state.scheduleLoop as AgentLoopState | undefined;
function response(name?: string, total = 25): Reply {
  return { tools: name ? [call(name)] : [], content: name ? '' : '我确认已经留言。', usage: { total_tokens: total } };
}

function fixture() {
  const events: Array<{type: string; data: JsonObject}> = [];
  const deliveries: string[] = [];
  const history: JsonObject[] = [];
  const save = (state: JsonObject) => { history.push(structuredClone(state)); };
  const execution: AgentExecutionHooks = {
    boundary: async state => save(state),
    afterTool: async (id, state) => { deliveries.push(id); save(state); },
  };
  const base = {
    execution, goal, signal, taskModeId: 'douyin',
    event: async (type, data) => { events.push({ type, data }); },
  } satisfies Pick<Options,'execution'|'goal'|'signal'|'taskModeId'|'event'>;
  return { events, deliveries, history, execution, base, checkpoint: () => history.at(-1)! };
}

test('numbered rounds use only new observed Douyin IDs and stop after two idle rounds', async () => {
  const { base, checkpoint, events, deliveries } = fixture();
  const rounds: Parameters<AgentScheduleLoop['beforeNextRound']>[0][] = [];
  const seen = [
    ['read_page', video(first)],
    ['read_page', video(first)],
    ['navigate', video(second)],
    ['click', video('7382152099435711817')],
    ['read_page', `https://douyin.com.fixture.invalid/video/7382152099435711817`],
  ];
  let steps = 0, hit = 0;
  const outcome = await runAgent({ ...base, loop: {
    async beforeNextRound(input) { rounds.push(input); return input.zeroProgress ? 'no_progress' : 'continue'; },
  }, model: {
    vision: false,
    async step(messages) {
      if (steps === 2) {
        assert.equal(messages[1].content, goal);
        assert.match(String(messages[2].content), new RegExp(first));
        assert.match(String(messages[2].content), /避免重复点赞、评论/);
        assert.equal(messages.some(message => message.role === 'tool'), false);
      }
      const step = steps++;
      return response(step % 2 === 0 ? seen[step / 2][0] : undefined);
    },
  }, async execute(name, _args, _signal, delivery) {
    const [expected, url] = seen[hit++];
    assert.equal(name, expected);
    const result: ToolResult = { ok: true, text: '同一模型自述，不是提交凭据', data: { url } };
    assert.ok(delivery);
    await delivery.finish(result);
    return result;
  } });
  assert.deepEqual(rounds, [1,2,3,4,5].map(round => ({ round, tokens: round * 50, zeroProgress: round === 5 })));
  assert.deepEqual(deliveries, [1,3,5,7,9].map(step => `step/${step}/tool/0`));
  assert.deepEqual(loopState(checkpoint())?.recentVideoIds, [first, second]);
  assert.deepEqual(events.filter(event => event.type === 'agent.loop.stopped'), [
    { type:'agent.loop.stopped', data: { reason:'no_progress', round: 5, tokens:250 } },
  ]);
  assert.equal(outcome.status, 'done');
  assert.doesNotMatch(outcome.summary, /已经留言/);
});

test('recovery charges an in-flight model reservation once and keeps monotonic delivery IDs', async () => {
  const { base, execution, checkpoint, deliveries, events } = fixture();
  const crash = new Error('fixture crash waiting for model');
  let steps = 0;
  const loop: AgentScheduleLoop = {
    async beforeNextRound({ round }) { return round === 1 ? 'continue' : 'session_ended'; },
  };
  await assert.rejects(runAgent({ ...base, loop, model: {
    vision: false,
    async step() {
      const step = steps++;
      if (step === 2) throw crash;
      return response(step === 0 ? 'read_page' : undefined);
    },
  }, async execute(_name, _args, _signal, delivery) {
    const result = { ok: true, text: 'first video', data: { url: video(first) } };
    await delivery!.finish(result);
    return result;
  } }), error => error === crash);
  const prior = checkpoint();
  assert.equal(prior.steps, 2);
  assert.equal(prior.spent, 50);
  assert.equal(loopState(prior)?.round, 2);
  assert.equal(loopState(prior)?.startSteps, 2);
  const reserved = loopState(prior)?.pendingTokens;
  assert.ok(typeof reserved === 'number' && reserved > 1600);

  let recoveredSteps = 0;
  const terminal = await runAgent({ ...base, loop, execution: { ...execution, checkpoint: prior, reconciling: true, observation: '原页仍可读' },
    model: { vision:false, async step(messages) {
      const step = recoveredSteps++;
      if (step === 0) {
        assert.match(String(messages[2].content), new RegExp(first));
        assert.match(String(messages.at(-1)?.content), /原页仍可读/);
        assert.equal(checkpoint().spent, 50 + reserved);
        assert.equal(checkpoint().steps, 3);
      }
      return response(step === 0 ? 'navigate' : undefined);
    } }, async execute(name, _args, _signal, delivery) {
      assert.equal(name, 'navigate');
      const result = { ok: true, text: 'second video', data: { url: video(second) } };
      await delivery!.finish(result);
      return result;
    } });
  assert.equal(terminal.status, 'done');
  assert.deepEqual(deliveries, ['step/1/tool/0','step/4/tool/0']);
  assert.equal(checkpoint().spent, 100 + reserved);
  assert.deepEqual(loopState(checkpoint())?.recentVideoIds, [first,second]);
  assert.deepEqual(events.at(-1), {type:'agent.loop.stopped',data:{reason:'session_ended',round:2,tokens:100 + reserved}});
});

test('a saved round boundary resumes before dispatch and keeps the same pause check', async () => {
  const { base, execution, checkpoint, events } = fixture();
  const cut = new Error('fixture crash at renewal check');
  const completed: Parameters<AgentScheduleLoop['beforeNextRound']>[0][] = [];
  const model = { vision:false, async step() { return response(); } };
  const execute = async () => { throw Error('the model requested no browser tools'); };
  await assert.rejects(runAgent({ ...base, model, execute, loop: {
    async beforeNextRound(input) { completed.push(input); throw cut; },
  } }), error => error === cut);
  const prior = checkpoint();
  assert.equal(loopState(prior)?.ending, true);
  assert.equal(loopState(prior)?.round, 1);
  const result = await runAgent({ ...base, model: { vision:false, async step() { return assert.fail('plan no longer active'); } }, execute,
    execution: { ...execution, checkpoint: prior, reconciling: true },
    loop: { async beforeNextRound(input) { completed.push(input); return 'schedule_stopped'; } },
  });
  assert.equal(result.status, 'done');
  assert.deepEqual(completed, [{ round:1,tokens:25,zeroProgress:false }, {round:1,tokens:25,zeroProgress:false}]);
  assert.deepEqual(events.at(-1), { type:'agent.loop.stopped',data:{ reason:'schedule_stopped',round:1,tokens:25 } });
});

test('a known model rate limit survives a concurrent pause and retains the estimate for the same step', async () => {
  const { base, execution, checkpoint, events } = fixture();
  const loop: AgentScheduleLoop = { async beforeNextRound() { return 'schedule_stopped'; } };
  let estimate = 0;
  const model = createModel({ url: 'http://127.0.0.1:1', key: 'local-model-fixture', model: 'fixture',
    fetchImpl: async () => {
      estimate = loopState(checkpoint())?.pendingTokens ?? 0;
      return new Response(null, { status: 429, headers: { 'retry-after': '1' } });
    },
  });
  const pausing: AgentExecutionHooks = { ...execution, async boundary(state, edge) {
    await execution.boundary(state, edge);
    if (estimate > 0) throw new AppError('task_execution_changed', '正在暂停', 409);
  } };
  const execute = async () => assert.fail('no browser calls in either model response');
  await assert.rejects(runAgent({ ...base, model, loop, execute, execution: pausing }), { code: 'model_rate_limited', retryAfterSeconds: 1 });
  assert.ok(estimate > 0);
  const saved = checkpoint();
  assert.equal(saved.spent, estimate);
  assert.equal(saved.steps, 0);
  assert.equal(loopState(saved)?.pendingTokens, undefined);
  const outcome = await runAgent({ ...base, execution: { ...execution, checkpoint: saved }, loop, execute, model: {
    vision: false, async step() { return response(); },
  } });
  assert.equal(outcome.status, 'done');
  assert.equal(checkpoint().spent, estimate + 25);
  assert.equal(checkpoint().steps, 1);
  assert.deepEqual(events.filter(event => event.type === 'agent.model.started').map(event => event.data.step), [1, 1]);
});

test('a loop respects the input-plus-output budget and cannot dispatch from an exhausted model reply', async () => {
  const { base, checkpoint, events } = fixture();
  const tokenBudget = 18_000;
  const result = await runAgent({ ...base, tokenBudget, requestMaxTokens:20_000, loop: {
    async beforeNextRound() { return assert.fail('exhausted budget must not proceed to a next round'); },
  }, model: {
    vision: false,
    async step(messages, maximum, _signal, toolMode) {
      assert.ok(toolMode && toolMode !== 'none');
      assert.equal(maximum + estimateModelInput(messages, modelToolContextBytes[toolMode]), tokenBudget);
      assert.equal(loopState(checkpoint())?.pendingTokens, tokenBudget);
      return response('click', tokenBudget);
    },
  }, async execute() { return assert.fail('refuse new page operations after exhaustion'); } });
  assert.equal(result.status, 'failed');
  assert.equal(checkpoint().steps, 1);
  assert.equal(checkpoint().spent, tokenBudget);
  assert.deepEqual(events.at(-1), { type:'agent.loop.stopped',data:{reason:'budget_exhausted',round:1,tokens:tokenBudget} });
});

test('a truncated model reply cannot dispatch the alleged tool or advance the round', async () => {
  const { base, checkpoint } = fixture();
  const result = await runAgent({ ...base, loop: {
    async beforeNextRound() { return assert.fail('truncated responses cannot finish a round'); },
  }, model: {
    vision: false,
    async step() { return { ...response('click'), finishReason: 'length' }; },
  }, async execute() { return assert.fail('truncated response must not drive the page'); } });
  assert.equal(result.status, 'failed');
  assert.equal(checkpoint().spent, 25);
  assert.equal(loopState(checkpoint())?.pendingTokens, undefined);
  assert.equal(loopState(checkpoint())?.ending, undefined);
});

test('per-round soft step boundaries do not retry interrupted writes or cross into verification', async () => {
  const { base, execution, events, deliveries, checkpoint } = fixture();
  const rounds: number[] = [];
  let steps = 0;
  const loop: AgentScheduleLoop = {
    async beforeNextRound(input) { rounds.push(input.round); return 'continue'; },
  };
  const result = await runAgent({ ...base, loop, maxSteps: 1, model: {
    vision: false,
    async step() { return response(steps++ === 0 ? 'read_page' : 'click'); },
  }, async execute(name, _args, _signal, delivery) {
    const receipt = { ok:true,text:name,data:{url:video(first)} };
    assert.ok(delivery);
    await delivery.finish(receipt, { uncertain:name === 'click' });
    return receipt;
  } });
  assert.equal(result.status, 'unknown');
  assert.deepEqual(rounds, [1]);
  assert.deepEqual(deliveries, ['step/1/tool/0','step/2/tool/0']);
  assert.equal(events.some(event => event.type === 'agent.loop.stopped'), false);
  const prior = checkpoint();
  let reads = 0;
  const reviewed = await runAgent({ ...base, loop, maxSteps: 4,
    execution: { ...execution, checkpoint: prior, reconciling: true,
      verification: { callId:'step/2/tool/0',tool:'click',outcome:'not_applied',note:'原页面人工核对' } },
    model: { vision:false, async step(_messages, _max, _signal, toolMode) {
      assert.equal(toolMode, 'observational');
      return response(['click','read_page'][reads++]);
    } },
    async execute(name, _args, _signal, delivery) {
      assert.equal(name,'read_page');
      const receipt = {ok:true,text:'original page',data:{url:video(second)}};
      await delivery!.finish(receipt);
      return receipt;
    },
  });
  assert.equal(reviewed.status, 'unknown');
  assert.deepEqual(rounds, [1]);
  assert.deepEqual(loopState(checkpoint())?.recentVideoIds, [first]);
  assert.deepEqual(deliveries, ['step/1/tool/0','step/2/tool/0','step/4/tool/0']);
});
