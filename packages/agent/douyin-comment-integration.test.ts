import assert from 'node:assert/strict';
import test from 'node:test';
import type { JsonObject, ToolResult } from '../contracts/index.ts';
import { runAgent } from './index.ts';
import type { AgentExecutionHooks } from './index.ts';
import type { ModelMessage } from './model.ts';

type ToolCall = NonNullable<ModelMessage['tool_calls']>[number];
const url = 'https://www.douyin.com/video/7300000000000000001';
const comment = '这个转场节奏卡得太准了，学到了';
const signal = new AbortController().signal;
const tool = (id: string, name: string, args: JsonObject): ToolCall => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

function observation(documentId: string, commentsLoaded: boolean, comments: string[]) {
  return {
    ok: true,
    text: 'fixture page data',
    data: { tabId: 1, documentId, url, title: '视频', elements: [
      { ref: documentId === 'doc-one' ? 'g1:e-input' : 'g2:e-input', tag: 'textarea', name: '评论', role: 'textbox' },
      { ref: documentId === 'doc-one' ? 'g1:e-send' : 'g2:e-send', tag: 'button', name: '发表评论', role: 'button' },
    ], douyinCommentObservation: { videoId: '7300000000000000001', commentsLoaded, comments } },
  } satisfies ToolResult;
}

async function executeScenario({ finishAfterRead = true, comments = [comment], loop = false, attemptEnterKey, attemptNoRefClick = false,
  baselineLoaded = true, baselineComments = [], attemptImplicitSubmit = false }: {
  finishAfterRead?: boolean; comments?: string[]; loop?: boolean; attemptEnterKey?: string; attemptNoRefClick?: boolean;
  baselineLoaded?: boolean; baselineComments?: string[]; attemptImplicitSubmit?: boolean;
} = {}) {
  const steps: ToolCall[] = [
    tool('open', 'tabs_create', { url, reuse: false }),
    tool('read-before', 'read_page', { tabId: 1 }),
    ...(attemptNoRefClick ? [tool('selector-click', 'click', { tabId: 1, text: '发送' })] : []),
    ...(attemptImplicitSubmit ? [tool('type-and-submit', 'type_text', { tabId: 1, ref: 'g1:e-input', text: comment, submit: true })] : []),
    tool('type', 'type_text', { tabId: 1, ref: 'g1:e-input', text: comment }),
    ...(attemptEnterKey ? [tool('enter', 'press_key', { tabId: 1, key: attemptEnterKey })] : []),
    tool('send', 'click', { tabId: 1, ref: 'g1:e-send' }),
  ];
  if (finishAfterRead) steps.push(
    tool('refresh', 'navigate', { tabId: 1, url }),
    tool('read-after', 'read_page', { tabId: 1 }),
    tool('type-duplicate', 'type_text', { tabId: 1, ref: 'g2:e-input', text: comment }),
    tool('send-duplicate', 'click', { tabId: 1, ref: 'g2:e-send' }),
  );
  let modelTurn = 0, clickCount = 0, readCount = 0;
  let toolInvocations = 0;
  const executedNames: string[] = [];
  const saved: Array<JsonObject> = [];
  const events: Array<{ type: string; data: JsonObject }> = [];
  const beforeNextRounds: number[] = [];
  const execution: AgentExecutionHooks = {
    boundary: async (checkpoint: JsonObject) => { saved.push(checkpoint); },
    afterTool: async (_callId, checkpoint) => { saved.push(checkpoint); },
  };
  const outcome = await runAgent({
    goal: '在抖音评论区发布这条评论并核验。', taskModeId: 'douyin', signal, execution,
    ...(loop ? { loop: { async beforeNextRound(input: { round: number }) {
      beforeNextRounds.push(input.round);
      return 'continue' as const;
    } } } : {}),
    event: async (type, data) => { events.push({ type, data }); },
    model: { vision: false, async step() {
      const next = steps[modelTurn++];
      return next ? { tools: [next], content: '', usage: { total_tokens: 1 } }
        : { tools: [], content: '评论任务已处理。', usage: { total_tokens: 1 } };
    } },
    async execute(name, args, _signal, delivery) {
      toolInvocations++;
      executedNames.push(name);
      let result: ToolResult;
      if (name === 'tabs_create') result = { ok: true, text: 'opened', data: { tabId: 1, url, documentId: 'doc-one' } };
      else if (name === 'read_page') {
        readCount++;
        result = observation(readCount === 1 ? 'doc-one' : 'doc-two', readCount > 1 || baselineLoaded, readCount > 1 ? comments : baselineComments);
      } else if (name === 'type_text') result = { ok: true, text: 'typed', evidence: { inputTarget: {
        documentId: readCount === 1 ? 'doc-one' : 'doc-two', url, tagName: 'textarea', role: 'textbox',
        placeholder: '评论', isContentEditable: false,
      } }, effect: { dispatched: true, verified: true } };
      else if (name === 'navigate') result = { ok: true, text: 'navigated', data: { tabId: 1, url, documentId: 'doc-two' } };
      else if (name === 'click') {
        clickCount++;
        assert.equal(clickCount, 1, 'the duplicate send must be blocked before browser dispatch');
        result = { ok: true, text: 'clicked', evidence: { targetInfo: {
          documentId: readCount === 1 ? 'doc-one' : 'doc-two', url, tagName: 'button', role: 'button',
          dataE2e: 'comment-send', accessibleName: '发表评论', isContentEditable: false,
        } }, effect: { dispatched: true, targetVerified: true } };
      } else assert.fail(`unexpected browser tool ${name}`);
      await delivery?.finish(result);
      return result;
    },
  });
  return { outcome, saved, toolInvocations, executedNames, clickCount, events, beforeNextRounds };
}

test('Agent persists a confirmed Douyin comment and blocks an identical later send before dispatch', async () => {
  const { outcome, saved, clickCount } = await executeScenario();
  assert.deepEqual(outcome, { status: 'done', summary: '评论任务已处理。' });
  assert.equal(clickCount, 1);
  const state = saved.at(-1)?.douyinComments as { pending: unknown[]; recentComments: unknown[] };
  assert.equal(state.pending.length, 0);
  assert.equal(state.recentComments.length, 1);
  const blockedReceipt = saved.findLast(checkpoint => {
    const messages = checkpoint.messages;
    return Array.isArray(messages) && messages.some(message => message && typeof message === 'object' &&
      'tool_call_id' in message && message.tool_call_id === 'send-duplicate');
  });
  assert.ok(blockedReceipt, 'the preflight rejection is recorded in the Agent transcript');
});

test('Agent blocks modified Enter while a tracked comment draft has an unverified focus', async () => {
  const { outcome, executedNames, clickCount } = await executeScenario({ attemptEnterKey: 'Control+Enter' });
  assert.equal(outcome.status, 'done');
  assert.equal(executedNames.includes('press_key'), false, 'Control+Enter is rejected before browser dispatch');
  assert.equal(clickCount, 1, 'the recognized send ref remains available');
});

test('Agent blocks NumpadEnter while a tracked comment draft is unresolved', async () => {
  const { outcome, executedNames, clickCount } = await executeScenario({ attemptEnterKey: 'NumpadEnter' });
  assert.equal(outcome.status, 'done');
  assert.equal(executedNames.includes('press_key'), false, 'NumpadEnter is rejected before browser dispatch');
  assert.equal(clickCount, 1, 'the recognized send ref remains available');
});

test('Agent rejects implicit submits and refuses to send with absent or already matching baseline', async () => {
  for (const baseline of [{ baselineLoaded: false }, { baselineComments: [comment] }]) {
    const { executedNames, clickCount } = await executeScenario({ ...baseline, finishAfterRead: false, attemptImplicitSubmit: true });
    assert.equal(executedNames.filter(name => name === 'type_text').length, 1, 'only replacement input may reach the browser');
    assert.equal(clickCount, 0);
  }
});

test('Agent blocks a selector or text click without a current element ref, even before typing a comment', async () => {
  const { outcome, executedNames, clickCount } = await executeScenario({ attemptNoRefClick: true });
  assert.equal(outcome.status, 'done');
  assert.equal(executedNames.includes('click'), true, 'only the later recognized send ref reaches the browser');
  assert.equal(clickCount, 1);
  assert.equal(executedNames.filter(name => name === 'click').length, 1);
});

test('Agent does not report success while a sent Douyin comment has no refreshed readback', async () => {
  const { outcome, saved, clickCount } = await executeScenario({ finishAfterRead: false });
  assert.equal(clickCount, 1);
  assert.equal(outcome.status, 'unknown');
  assert.match(outcome.summary, /尚未在同一视频的新文档中读回正文/);
  const checkpoint = saved.findLast(value => {
    const comments = value.douyinComments as { pending?: unknown[] } | undefined;
    return comments?.pending?.length === 1;
  });
  assert.ok(checkpoint, 'the submitted comment is checkpointed with the tool receipt');
});

test('Agent reports a loaded same-video readback without the comment as failed', async () => {
  const { outcome, clickCount } = await executeScenario({ comments: [] });
  assert.equal(clickCount, 1);
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.summary, /没有读回本次评论正文/);
});

test('Douyin schedule loops stop for pending comment verification and preserve the unknown checkpoint', async () => {
  const { outcome, saved, events, beforeNextRounds } = await executeScenario({ finishAfterRead: false, loop: true });
  assert.equal(outcome.status, 'unknown');
  assert.deepEqual(beforeNextRounds, [], 'the next scheduled round cannot start with an unverified comment');
  assert.deepEqual(events.findLast(event => event.type === 'agent.loop.stopped')?.data.reason, 'comment_verification_pending');
  const checkpoint = saved.at(-1)!;
  const { restoreAgentCheckpoint } = await import('./execution.ts');
  const restored = restoreAgentCheckpoint(checkpoint, 'system', { boundary: async () => {}, afterTool: async () => {} });
  assert.equal(restored.douyinComments?.pending.length, 1);
  assert.equal(restored.scheduleLoop?.stopped, 'comment_verification_pending');
});
