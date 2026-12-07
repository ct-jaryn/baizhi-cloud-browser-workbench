import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Task } from '../../../packages/contracts/index.js';
import { BrowserEgress } from '../src/browser-egress';
import type { EgressGate } from '../src/browser-egress';
import { BrowserHandoff } from '../src/browser-handoff';
import type { HandoffGate } from '../src/browser-handoff';
import { TaskDetail } from '../src/task-view';
import { AccessManagement } from '../src/access-management';
import { request, taskPath } from '../src/api';
import { setAppStatus } from '../src/features';

const query = new URLSearchParams(location.search);
const taskId = query.get('taskId')!;
const revision = Number(query.get('revision'));
const now = new Date().toISOString();
const task: Task = {
  id: taskId, title: '暂停的浏览器夹具', goal: '验证当前会话的控制状态', mode: 'agent', status: 'running',
  createdAt: now, updatedAt: now, browser: { status: 'ready' },
  execution: { revision, phase: 'paused', reason: 'user', updatedAt: now },
};
const releasingTask: Task = {
  id: taskId, title: '网页操作已完成', goal: '核对原会话释放', mode: 'external', status: 'done',
  createdAt: now, updatedAt: now, browser: { status: 'release_pending', billingStatus: 'reserved' },
  browserWait: { reason: 'release_confirmation', awaitingCreateReceipt: true },
};
const reportedTask: Task = {
  ...releasingTask, status: 'failed', browser: { status: 'released' }, browserWait: undefined,
  externalRootId: '91a8fde3-b418-40ab-96c3-48fcebbf7782', attempt: 2,
  externalReport: {
    source: 'assistant', counts: { done: 1, failed: 0, unknown: 1 },
    items: [
      { title: '第一项结果', status: 'done', url: 'https://example.test/first', note: '外部助手读回了原页面' },
      { title: '第二项结果', status: 'unknown' },
    ],
  },
};
const firstAttempt: Task = {
  ...releasingTask, id: reportedTask.externalRootId!, status: 'cancelled', browser: { status: 'released' }, browserWait: undefined,
  summary: '首轮结果保存在原任务。',
};
const latestAttempt: Task = {
  ...releasingTask, id: 'ed980a28-0518-44ad-b436-9b54c9592fcc', status: 'running',
  browser: { status: 'ready' }, browserWait: undefined, externalRootId: firstAttempt.id, attempt: 3,
};
const base = `/api/tasks/${taskId}/browser`;
const mode = query.get('mode');
if (mode === 'access') setAppStatus('full', undefined);
const noChange = () => {};
const onUnauthorized = () => { throw new Error('Unexpected loss of product authentication.'); };

function selectedReportTask() {
  if (location.hash === `#/tasks/${firstAttempt.id}`) return firstAttempt;
  if (location.hash === `#/tasks/${latestAttempt.id}`) return latestAttempt;
  return reportedTask;
}

function Fixture() {
  const [gate, setGate] = useState<HandoffGate | EgressGate>();
  const [report, setReport] = useState(selectedReportTask);
  const [release, setRelease] = useState(releasingTask);
  const refreshRelease = useCallback(() => {
    void request<{ task: Task }>(taskPath(taskId)).then(({ task }) => setRelease(task));
  }, []);
  useEffect(() => {
    if (mode !== 'report') return;
    const navigate = () => setReport(selectedReportTask());
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);
  if (mode === 'access') return <AccessManagement onUnauthorized={onUnauthorized} />;
  const detail = mode === 'task' ? task : mode === 'release' ? release : mode === 'report' ? report : null;
  if (detail) {
    return <TaskDetail key={detail.id} id={detail.id} task={detail}
      onChange={mode === 'release' ? refreshRelease : noChange} onFinished={noChange} onUnauthorized={onUnauthorized} />;
  }
  return <>
    {mode === 'egress'
      ? <BrowserEgress path={base + '/egress'} control={{ revision, allowed: true, disabled: false, onGate: setGate }} onUnauthorized={onUnauthorized} />
      : <BrowserHandoff path={base + '/handoff'} revision={revision} allowed disabled={false} closing={false} onGate={setGate}
        onUnauthorized={onUnauthorized} />}
    <output data-testid="control-gate">{JSON.stringify(gate ?? null)}</output>
  </>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><Fixture /></StrictMode>);
