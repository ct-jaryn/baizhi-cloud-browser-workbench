import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { CapyBrowser } from '../packages/browser/index.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDER_ID = /^[a-zA-Z0-9_-]{1,160}$/;
const CONTROL_GRANT_ID = /^cgr_[a-f0-9]{32}$/;
const MAX_EXPECTED = 100;
const PROVIDER_CONCURRENCY = 8;
const idleHuman = new Set(['none', 'completed', 'cancelled', 'expired', 'revoked']);

export type BrowserCohortExpected = { taskId: string; runId: string };
export type BrowserCohortSession = {
  taskId: string;
  runId: string;
  state: 'ready' | 'released' | 'other';
  fingerprint?: string;
  continuity?: string;
};
export type BrowserCohortObservation = { observedAt: string; sessions: BrowserCohortSession[] };

type CohortRow = {
  task_id: string;
  org_id: string | null;
  actor_id: string | null;
  eligible: boolean;
  task_status: string | null;
  session_id: string | null;
  browser_status: string | null;
  slot: number | null;
  unexpired: boolean;
  worker_id: string | null;
  lease_valid: boolean;
  discontinuity_id: string;
  control_revision: number | null;
  control_grant_id: string | null;
};

function hash(...parts: string[]) {
  return createHash('sha256').update(parts.join('\0')).digest('hex');
}

function validExpected(expected: readonly BrowserCohortExpected[]) {
  return Array.isArray(expected) && expected.length > 0 && expected.length <= MAX_EXPECTED &&
    expected.every(item => item && UUID.test(item.taskId) && UUID.test(item.runId)) &&
    new Set(expected.map(item => item.taskId.toLowerCase())).size === expected.length &&
    new Set(expected.map(item => item.runId.toLowerCase())).size === expected.length;
}

function localState(row: CohortRow): 'ready' | 'released' | 'other' {
  if (!row.eligible || !row.session_id || !PROVIDER_ID.test(row.session_id)) return 'other';
  if (row.task_status === 'running' && row.browser_status === 'ready' && row.slot !== null && row.unexpired &&
      row.worker_id && row.lease_valid && row.control_revision && row.control_grant_id) return 'ready';
  if (row.browser_status === 'released' && row.slot === null) return 'released';
  return 'other';
}

function controlContinuity(batchId: string, row: CohortRow) {
  return hash('browser-cohort-continuity-v2', batchId, row.session_id ?? '', row.discontinuity_id,
    row.worker_id ?? '', String(row.control_revision ?? ''), row.control_grant_id ?? '');
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function providerMatches(run: Record<string, unknown>, state: 'ready' | 'released', row: CohortRow) {
  if (run.session_id !== row.session_id || run.status !== state) return false;
  if (state === 'released') return true;
  const grant = object(run.control_grant);
  return typeof run.expires_at === 'string' && Date.parse(run.expires_at) > Date.now() &&
    run.control_state === 'agent' && (run.human_action_status === undefined || idleHuman.has(String(run.human_action_status))) &&
    run.cleanup_managed_by !== 'platform' && grant?.phase === 'claimed' && grant.id === row.control_grant_id &&
    (run.runtime_connection === undefined || object(run.runtime_connection)?.state === 'connected');
}

function outputRow(batchId: string, expected: BrowserCohortExpected, row: CohortRow | undefined,
  state: BrowserCohortSession['state'], sameIdentity: boolean): BrowserCohortSession {
  const result: BrowserCohortSession = { taskId: expected.taskId, runId: expected.runId, state };
  if (!row?.eligible || !sameIdentity || !row.session_id || !PROVIDER_ID.test(row.session_id)) return result;
  result.fingerprint = hash('browser-cohort-v1', batchId, row.session_id);
  result.continuity = controlContinuity(batchId, row);
  return result;
}

/**
 * Build a read-only observer for one authorized test cohort. The database
 * association uses the original browser-smoke idempotency key and never treats
 * the application task UUID as a supplier session ID.
 */
export function createBrowserCohortObserver(pool: Pick<Pool, 'query'>, provider: Pick<CapyBrowser, 'getRunDetails'>, batchId: string) {
  if (typeof batchId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(batchId)) {
    throw new Error('浏览器并发批次编号无效。');
  }

  async function readRows(expected: readonly BrowserCohortExpected[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    try {
      // Promote only connected receipts fenced to the browser run in this row.
      // Read the grant ID for provider comparison without loading the full receipt.
      const result = await pool.query<CohortRow>(`
        WITH expected AS (
          SELECT * FROM unnest($1::uuid[],$2::text[]) WITH ORDINALITY AS e(task_id,request_key,ordinal)
        )
        SELECT e.task_id::text AS task_id,t.org_id,t.actor_id,t.status AS task_status,
          (t.id IS NOT NULL AND t.idempotency_key=e.request_key AND t.mode='external' AND t.purpose IS NULL
            AND t.miaoxiang_batch IS NULL AND NOT t.external_model_delegated
            AND NOT EXISTS (SELECT 1 FROM cloud_external_task_attempts a WHERE a.root_task_id=t.id OR a.task_id=t.id)) AS eligible,
          b.session_id,b.status AS browser_status,b.slot,
          coalesce(b.expires_at > clock_timestamp(),false) AS unexpired,
          t.worker_id,coalesce(t.lease_until > clock_timestamp(),false) AS lease_valid,
          control.revision AS control_revision,control.receipt->>'grantId' AS control_grant_id,
          coalesce((SELECT max(ev.id)::text FROM cloud_task_events ev WHERE ev.task_id=t.id AND (
            ev.type IN ('browser.release_pending','browser.reservation_released') OR
            ev.type='browser.updated' AND ev.data->>'status' IS NOT NULL AND ev.data->>'status'<>'ready'
          )), '0') AS discontinuity_id
        FROM expected e
        LEFT JOIN cloud_tasks t ON t.id=e.task_id
        LEFT JOIN cloud_browser_runs b ON b.task_id=t.id
        LEFT JOIN cloud_browser_control_grants control ON control.task_id=b.task_id AND control.session_id=b.session_id
          AND control.revision>0 AND control.receipt->'revision'=to_jsonb(control.revision)
          AND control.receipt->>'sessionId'=b.session_id AND control.receipt->>'state'='connected'
          AND control.receipt->>'grantId' ~ $3
        ORDER BY e.ordinal`, [expected.map(item => item.taskId), expected.map(item => `browser-smoke:${item.runId}`),
        CONTROL_GRANT_ID.source]);
      return result.rows;
    } catch {
      throw new Error('浏览器并发核验暂不可用。');
    }
  }

  return async function observe(expected: readonly BrowserCohortExpected[], signal?: AbortSignal): Promise<BrowserCohortObservation> {
    if (!validExpected(expected)) throw new Error('浏览器并发核验任务清单无效。');
    const rows = await readRows(expected, signal);
    signal?.throwIfAborted();

    const eligible = rows.filter(row => row.eligible);
    const identities = new Set(eligible.map(row => `${row.org_id}\0${row.actor_id}`));
    const sameIdentity = identities.size <= 1;
    const byTask = new Map(rows.map(row => [row.task_id.toLowerCase(), row]));
    const local = expected.map(item => {
      const row = byTask.get(item.taskId.toLowerCase());
      return { item, row, state: sameIdentity && row ? localState(row) : 'other' as const };
    });
    const duplicateSessions = new Set<string>();
    const seenSessions = new Set<string>();
    for (const entry of local) {
      const id = entry.row?.session_id;
      if (!id || entry.state === 'other') continue;
      if (seenSessions.has(id)) duplicateSessions.add(id);
      seenSessions.add(id);
    }

    const sessions = new Array<BrowserCohortSession>(expected.length);
    let next = 0;
    async function worker() {
      for (;;) {
        signal?.throwIfAborted();
        const index = next++;
        if (index >= local.length) return;
        const entry = local[index]!;
        const { item, row } = entry;
        let state: BrowserCohortSession['state'] = entry.state;
        const sessionId = row?.session_id;
        if (state !== 'other' && row && sessionId && !duplicateSessions.has(sessionId)) {
          try {
            if (!providerMatches(await provider.getRunDetails(sessionId, signal), state, row)) state = 'other';
          } catch {
            if (signal?.aborted) throw new Error('浏览器并发核验已取消。');
            state = 'other';
          }
        } else if (sessionId && duplicateSessions.has(sessionId)) {
          state = 'other';
        }
        sessions[index] = outputRow(batchId, item, row, state, sameIdentity);
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(PROVIDER_CONCURRENCY, local.length) }, () => worker()));
    } catch {
      if (signal?.aborted) throw new Error('浏览器并发核验已取消。');
      throw new Error('浏览器并发核验暂不可用。');
    }

    // Provider reads run in batches. Verify all ready candidates against another
    // database snapshot so a reconnect during those reads cannot count as ready.
    const ready = sessions.filter(entry => entry.state === 'ready');
    if (ready.length) {
      const latest = await readRows(ready, signal);
      signal?.throwIfAborted();
      const latestByTask = new Map(latest.map(row => [row.task_id.toLowerCase(), row]));
      for (const entry of ready) {
        const row = latestByTask.get(entry.taskId.toLowerCase());
        if (!row || localState(row) !== 'ready' || controlContinuity(batchId, row) !== entry.continuity) entry.state = 'other';
      }
    }
    return { observedAt: new Date().toISOString(), sessions };
  };
}
