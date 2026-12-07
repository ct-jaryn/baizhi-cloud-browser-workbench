import { AppError, observationalBrowserTools } from '../../packages/contracts/index.ts';
import { webSearchName } from '../../packages/contracts/internal-browser-search.ts';
import type { ClaimedJob, ExecutionPhase, JsonObject, Principal } from '../../packages/contracts/index.ts';
import type { AgentExecutionHooks, AgentToolDelivery } from '../../packages/agent/index.ts';
import type { ExecutionCheckpoint, TaskExecutionStore } from '../../packages/domain/task-execution/index.ts';
import type { Repository } from '../../packages/storage/index.ts';
import { InterruptedDelivery, ReconnectBrowser } from './browser.ts';
import type { createBrowsers } from './browser.ts';

function parking(phase: ExecutionPhase) { return phase === 'pausing' || phase === 'verification_required'; }

const pauseSignal = () => new AppError('task_execution_changed', '任务正在进入暂停或待核对状态。', 409);
const codeOf = (error: unknown) => error instanceof AppError ? error.code : undefined;

export function continuationLimits(checkpoint: JsonObject | undefined, continuationId: string | undefined,
  tokenBudget: number, maxSteps: number) {
  if (!continuationId) return { tokenBudget, maxSteps };
  if (!checkpoint) throw new AppError('task_checkpoint_invalid', '续跑任务缺少来源检查点。', 409);
  const readCount = (key: 'spent' | 'steps') => {
    const value = checkpoint[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new AppError('task_checkpoint_invalid', '续跑检查点的累计用量无法恢复。', 409);
    }
    return value;
  };
  const spent = readCount('spent');
  const steps = readCount('steps');
  let baseSpent = spent;
  let baseSteps = steps;
  if (checkpoint.continuationId === continuationId && checkpoint.continuationBase !== undefined) {
    const rawBase = checkpoint.continuationBase;
    if (!rawBase || typeof rawBase !== 'object' || Array.isArray(rawBase)) {
      throw new AppError('task_checkpoint_invalid', '续跑检查点的预算起点无法恢复。', 409);
    }
    const base = rawBase as JsonObject;
    if (
        typeof base.spent !== 'number' || !Number.isSafeInteger(base.spent) || base.spent < 0 || base.spent > spent ||
        typeof base.steps !== 'number' || !Number.isSafeInteger(base.steps) || base.steps < 0 || base.steps > steps) {
      throw new AppError('task_checkpoint_invalid', '续跑检查点的预算起点无法恢复。', 409);
    }
    baseSpent = base.spent;
    baseSteps = base.steps;
  }
  return {
    tokenBudget: Math.min(Number.MAX_SAFE_INTEGER, baseSpent + tokenBudget),
    maxSteps: Math.min(Number.MAX_SAFE_INTEGER, baseSteps + maxSteps),
  };
}

export function createAgentExecution(store: TaskExecutionStore, repo: Repository, browsers: ReturnType<typeof createBrowsers>,
  job: ClaimedJob, signal: AbortSignal, continuationOf?: string) {
  const principal: Principal = { orgId: job.orgId, actorId: job.actorId, role: 'admin' };

  async function park() {
    await browsers.disconnect(job.taskId);
    await store.park(job);
  }

  async function prepare(loaded: ExecutionCheckpoint, { finalizeOnly = false } = {}): Promise<AgentExecutionHooks | null> {
    if (parking(loaded.execution.phase)) { await park(); return null; }
    const { verification } = loaded;
    const savedVerificationId = loaded.checkpoint?.verificationCallId;
    if (verification && !loaded.checkpoint || savedVerificationId !== undefined && savedVerificationId !== verification?.callId) {
      throw new AppError('task_checkpoint_invalid', '原任务检查点无法恢复，无法继续只读核查。', 409);
    }
    const browser = await repo.getBrowser(job.taskId);
    const resuming = loaded.execution.phase === 'resuming';
    const firstVerification = verification && savedVerificationId !== verification.callId;
    const interrupted = loaded.interrupted && loaded.interrupted.callId !== verification?.callId;
    const savedOutcome = loaded.checkpoint?.outcome !== undefined && !interrupted && !firstVerification;
    // A ready session can still be waiting for its first control connection.
    // Before any tool delivery, the saved batch has no browser references to reconcile.
    const lostConnection = loaded.checkpoint && (verification || loaded.hasToolDelivery && browser?.status === 'ready') &&
      !browsers.hasConnection(job.taskId);
    const reconciling = !finalizeOnly && (resuming || Boolean(firstVerification) || !savedOutcome && Boolean(job.recovered || interrupted || lostConnection));
    const observation = reconciling ? await browsers.observeForResume(job, signal, verification?.sessionId) : undefined;
    if (resuming) await store.activate(job);

    let verificationRequired = false;
    return {
      checkpoint: loaded.checkpoint, reconciling, observation,
      ...(verification ? { verification: { callId: verification.callId, tool: verification.tool, outcome: verification.outcome, note: verification.note } } : {}),
      async boundary(checkpoint) {
        if (verificationRequired) throw pauseSignal();
        const control = await store.checkpoint(job, checkpoint);
        if (control.phase !== 'active') throw pauseSignal();
      },
      async afterTool(callId, checkpoint, _result, uncertain) {
        const control = await store.finishTool(job, callId, checkpoint, { uncertain });
        verificationRequired = control.phase === 'verification_required';
      },
    };
  }

  return {
    get: () => store.get(principal, job.taskId),
    load: () => continuationOf ? store.loadContinuation(job, continuationOf) : store.load(job),
    reconcileCancellation: () => store.reconcileDelivery(job),
    prepare,
    gate(name: string, delivery: AgentToolDelivery) {
      return {
        // A search consumes a durable attempt but does not edit the task's business page.
        before: () => store.beginTool(job, delivery.callId, name, name !== webSearchName && !observationalBrowserTools.has(name)),
        finish: delivery.finish,
      };
    },
    propagates(error: unknown) {
      return error instanceof InterruptedDelivery || error instanceof ReconnectBrowser ||
        ['task_cancelled', 'task_closing', 'lease_lost', 'task_execution_changed', 'cloud_browser_handoff', 'task_tool_pending',
          'task_tool_already_recorded', 'task_verification_session_unavailable'].includes(codeOf(error) ?? '');
    },
    async settle(error: unknown) {
      const code = codeOf(error);
      if (error instanceof InterruptedDelivery || error instanceof ReconnectBrowser || code === 'task_tool_pending' || code === 'task_tool_already_recorded') {
        await browsers.disconnect(job.taskId);
        const control = await store.reconcileDelivery(job);
        if (parking(control.phase)) await store.park(job);
        else await repo.deferJob(job, 1);
        return true;
      }
      if (code === 'cloud_browser_handoff') await store.pauseForHuman(job);
      const current = await store.get(principal, job.taskId);
      if (!current || !parking(current.phase)) return false;
      await park();
      return true;
    },
  };
}
