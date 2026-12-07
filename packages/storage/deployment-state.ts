import type { PoolClient } from 'pg';
import { AppError } from '../contracts/index.ts';

type Database = Pick<PoolClient, 'query'>;
const blockerKeys = [
  'activeTasks', 'activeJobs', 'unreleasedBrowsers', 'pendingToolDeliveries', 'pendingScheduleRuns',
  'activeCollectionRuns', 'activeCollectionSources', 'inFlightPublishing', 'activePublishingPlanRuns', 'activePublishingWritingPlans',
  'inFlightBrowserHandoffs', 'inFlightBrowserEgress', 'inFlightExternalSyncs',
] as const;
type BlockerKey = typeof blockerKeys[number];
type Counts = Record<BlockerKey, number> & { unknownTasks: number; pendingBillingChecks: number; enabledSchedules: number };
export type DeploymentState = { blockers: { key: BlockerKey; count: number }[]; counts: Counts };
export type RestoredDeployment = {
  schedulesDisabled: number;
  billingChecksDisabled: number;
  taskLeasesCleared: number;
  publishingPermitsRevoked: number;
  expiredControlRequestsCleared: number;
  expiredExternalSyncsCleared: number;
  externalConnectionsRevoked: number;
  enrollmentKeysRevoked: number;
};

// Expiry does not prove that a cloud resource was freed. The worker proves
// release by storing its original session ID or a definitive startup failure.
// A failed local reservation with a dispatched create key and no session ID
// still cannot prove that the upstream operation never allocated a browser.
function observe(hasPlanRuns: boolean, hasWritingPlans: boolean) {
  // Existing archives may predate either publishing plan migration.
  const planRuns = hasPlanRuns ? "(SELECT count(*)::int FROM publishing_plan_runs WHERE status IN ('scheduled','running','paused','stopping'))" : '0';
  const writingPlans = hasWritingPlans ? "(SELECT count(*)::int FROM publishing_writing_plans WHERE status='active')" : '0';
  return `SELECT
  (SELECT count(*)::int FROM cloud_tasks WHERE status IN ('queued','running')) AS "activeTasks",
  (SELECT count(*)::int FROM cloud_jobs WHERE status IN ('queued','running')) AS "activeJobs",
  (SELECT count(*)::int FROM cloud_browser_runs WHERE slot IS NOT NULL OR status NOT IN ('released','failed')
    OR status='released' AND session_id IS NULL OR (session_id IS NOT NULL)<>create_dispatched) AS "unreleasedBrowsers",
  (SELECT count(*)::int FROM cloud_task_tool_deliveries WHERE status='begun') AS "pendingToolDeliveries",
  (SELECT count(*)::int FROM cloud_schedule_runs WHERE status IN ('queued','dispatching')) AS "pendingScheduleRuns",
  (SELECT count(*)::int FROM cloud_collection_runs WHERE status IN ('pending','running','stopping')) AS "activeCollectionRuns",
  (SELECT count(*)::int FROM cloud_collection_sources s JOIN cloud_collection_runs r ON r.id=s.run_id AND r.org_id=s.org_id
    WHERE s.status IN ('dispatching','running') OR s.status='pending' AND r.status IN ('pending','running','stopping')) AS "activeCollectionSources",
  (SELECT count(*)::int FROM publishing_submissions WHERE state='dispatching' OR state='authorized' AND dispatched_at IS NOT NULL) AS "inFlightPublishing",
  ${planRuns} AS "activePublishingPlanRuns",
  ${writingPlans} AS "activePublishingWritingPlans",
  (SELECT count(*)::int FROM cloud_task_handoff_requests WHERE status='pending' AND deadline_at>statement_timestamp()) AS "inFlightBrowserHandoffs",
  (SELECT count(*)::int FROM cloud_task_egress_requests WHERE status='pending' AND deadline_at>statement_timestamp()) AS "inFlightBrowserEgress",
  (SELECT count(*)::int FROM cloud_external_kb_sources WHERE sync_until>statement_timestamp()) AS "inFlightExternalSyncs",
  (SELECT count(*)::int FROM cloud_tasks WHERE status='unknown') AS "unknownTasks",
  (SELECT count(*)::int FROM cloud_browser_runs WHERE status IN ('released','failed') AND next_billing_check_at IS NOT NULL) AS "pendingBillingChecks",
  (SELECT count(*)::int FROM cloud_schedules WHERE enabled) AS "enabledSchedules"`;
}

async function observation(client: Database) {
  const { rows: [row] } = await client.query<{ has_plans: boolean; has_writing: boolean }>(`SELECT
    to_regclass('publishing_plan_runs') IS NOT NULL AS has_plans,
    to_regclass('publishing_writing_plans') IS NOT NULL AS has_writing`);
  return observe(row.has_plans, row.has_writing);
}

function blockers(counts: Counts): DeploymentState['blockers'] {
  return blockerKeys.filter(key => counts[key] > 0).map(key => ({ key, count: counts[key] }));
}

/** Call with all database writers and provider controllers stopped. */
export async function inspectDeploymentState(client: Database): Promise<DeploymentState> {
  const { rows: [counts] } = await client.query<Counts>(await observation(client));
  return { blockers: blockers(counts), counts };
}

/** Inspect the dedicated restore database before any restored DDL is applied. */
export async function assertEmptyDeploymentTarget(client: Database): Promise<void> {
  const { rows: [row] } = await client.query<{ empty: boolean; registry_exists: boolean }>(`WITH
    restore_schema AS (SELECT current_schema() AS name),
    registry AS (SELECT c.oid,c.reltype,c.relpersistence FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='jaryn_recovery' AND c.relname='restore_state' AND c.relkind='r'),
    registry_index AS (SELECT c.oid FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON i.indexrelid=c.oid JOIN registry r ON i.indrelid=r.oid
      WHERE c.relname='restore_state_pkey' AND i.indisprimary AND i.indisvalid AND i.indkey::text='1'),
    registry_types AS (SELECT t.oid FROM pg_catalog.pg_type t JOIN registry r ON t.oid=r.reltype OR t.typelem=r.reltype),
    registry_fields AS (SELECT array_agg(a.attname||':'||format_type(a.atttypid,a.atttypmod)||':'||a.attnotnull::text ORDER BY a.attnum) AS columns
      FROM pg_catalog.pg_attribute a JOIN registry r ON r.oid=a.attrelid WHERE a.attnum>0 AND NOT a.attisdropped),
    db AS (SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database())
    SELECT coalesce((SELECT name !~ '^pg_' AND name NOT IN ('information_schema','jaryn_recovery') FROM restore_schema),false)
      AND EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname='public')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n, restore_schema s
        WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema','public','jaryn_recovery',s.name))
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname IN ('public',(SELECT name FROM restore_schema)))
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_namespace n ON d.refclassid='pg_namespace'::regclass AND d.refobjid=n.oid
        WHERE n.nspname IN ('public',(SELECT name FROM restore_schema)))
      AND (NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname='jaryn_recovery') OR (
        EXISTS (SELECT 1 FROM registry WHERE relpersistence='p') AND EXISTS (SELECT 1 FROM registry_index)
        AND (SELECT columns FROM registry_fields)=ARRAY['schema_name:text:true','archive_id:uuid:true','archive_digest:text:true',
          'phase:text:true','receipt:jsonb:false','updated_at:timestamp with time zone:true']
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t JOIN registry r ON r.oid=t.tgrelid WHERE NOT t.tgisinternal)
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='jaryn_recovery' AND c.oid NOT IN (SELECT oid FROM registry UNION ALL SELECT oid FROM registry_index))
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_namespace n ON d.refclassid='pg_namespace'::regclass AND d.refobjid=n.oid
          WHERE n.nspname='jaryn_recovery' AND NOT (d.classid='pg_class'::regclass AND d.objid IN (SELECT oid FROM registry UNION ALL SELECT oid FROM registry_index)
            OR d.classid='pg_type'::regclass AND d.objid IN (SELECT oid FROM registry_types)))
      ))
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname<>'plpgsql')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_event_trigger)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_publication)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_subscription s JOIN db ON db.oid=s.subdbid)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_foreign_data_wrapper)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_foreign_server)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_largeobject_metadata)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl) AS empty,
      EXISTS (SELECT 1 FROM registry) AS registry_exists`);
  const occupied = () => new AppError('deployment_target_not_empty', '恢复目标数据库已有其他对象，须使用专用空数据库。', 409);
  if (!row?.empty) throw occupied();
  if (row.registry_exists) {
    const unrelated = await client.query('SELECT 1 FROM jaryn_recovery.restore_state WHERE schema_name<>current_schema() LIMIT 1');
    if (unrelated.rowCount) throw occupied();
  }
}

/**
 * Finalize imported state in the caller's offline restore transaction. The
 * same statement checks the entire queue before changing anything. The caller
 * can record its completion marker in this transaction and commit together.
 */
export async function prepareRestoredDeployment(client: Database): Promise<RestoredDeployment> {
  const ready = blockerKeys.map(key => `"${key}"=0`).join(' AND ');
  const observePlan = await observation(client);
  const actor = 'deployment:restore';
  const { rows: [row] } = await client.query<{ counts: Counts; restored: RestoredDeployment }>(`WITH
    observed AS MATERIALIZED (${observePlan}), ready AS (SELECT 1 FROM observed WHERE ${ready}),
    schedules AS (UPDATE cloud_schedules SET enabled=false,next_run_at=NULL,revision=revision+1,updated_at=statement_timestamp()
      WHERE enabled AND EXISTS (SELECT 1 FROM ready) RETURNING id),
    billing AS (UPDATE cloud_browser_runs SET next_billing_check_at=NULL WHERE next_billing_check_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM ready) RETURNING task_id),
    leases AS (UPDATE cloud_tasks SET worker_id=NULL,lease_until=NULL WHERE (worker_id IS NOT NULL OR lease_until IS NOT NULL)
      AND EXISTS (SELECT 1 FROM ready) RETURNING id),
    permits AS (UPDATE publishing_submissions SET state='revoked',updated_at=statement_timestamp()
      WHERE state='authorized' AND dispatched_at IS NULL AND EXISTS (SELECT 1 FROM ready) RETURNING org_id,id,draft_id,task_id),
    drafts AS (UPDATE publishing_drafts d SET state='draft',updated_at=statement_timestamp() FROM permits p
      WHERE d.id=p.draft_id AND d.org_id=p.org_id AND d.state='authorized' RETURNING d.id),
    permit_audit AS (INSERT INTO publishing_audit(org_id,actor_id,action,entity_id,detail)
      SELECT org_id,$1,'submission.revoked',id,jsonb_build_object('taskId',task_id,'reason','deployment_restore') FROM permits),
    handoffs AS (UPDATE cloud_task_handoff_requests SET status='unknown',failure_code='task_handoff_unconfirmed',updated_at=statement_timestamp()
      WHERE status='pending' AND deadline_at<=statement_timestamp() AND EXISTS (SELECT 1 FROM ready) RETURNING task_id),
    egress AS (UPDATE cloud_task_egress_requests SET status='unknown',failure_code='task_egress_unconfirmed',updated_at=statement_timestamp()
      WHERE status='pending' AND deadline_at<=statement_timestamp() AND EXISTS (SELECT 1 FROM ready) RETURNING task_id),
    syncs AS (UPDATE cloud_external_kb_sources SET sync_token=NULL,sync_until=NULL,updated_at=statement_timestamp()
      WHERE sync_until<=statement_timestamp() AND EXISTS (SELECT 1 FROM ready) RETURNING id),
    keys AS (UPDATE cloud_enrollment_keys SET revoked_at=statement_timestamp() WHERE revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM ready) RETURNING org_id,id),
    connections AS (UPDATE cloud_access_requests a SET status='revoked',revoked_at=statement_timestamp()
      FROM cloud_enrollment_keys k WHERE a.key_id=k.id AND a.status IN ('pending','approved') AND EXISTS (SELECT 1 FROM ready)
      RETURNING k.org_id,k.id AS key_id,a.id),
    access_audit AS (INSERT INTO cloud_access_audit(org_id,actor_id,action,key_id,request_id)
      SELECT org_id,$1,'key.revoked',id,NULL FROM keys
      UNION ALL SELECT org_id,$1,'connection.revoked',key_id,id FROM connections)
    SELECT row_to_json(observed) AS counts, jsonb_build_object(
      'schedulesDisabled',(SELECT count(*)::int FROM schedules),
      'billingChecksDisabled',(SELECT count(*)::int FROM billing),
      'taskLeasesCleared',(SELECT count(*)::int FROM leases),
      'publishingPermitsRevoked',(SELECT count(*)::int FROM permits),
      'expiredControlRequestsCleared',(SELECT count(*)::int FROM handoffs) + (SELECT count(*)::int FROM egress),
      'expiredExternalSyncsCleared',(SELECT count(*)::int FROM syncs),
      'externalConnectionsRevoked',(SELECT count(*)::int FROM connections),
      'enrollmentKeysRevoked',(SELECT count(*)::int FROM keys)) AS restored FROM observed`, [actor]);
  const unsafe = blockers(row.counts);
  if (unsafe.length) throw new AppError('deployment_not_quiescent',
    `还有未收尾的工作或云资源（${unsafe.map(({ key, count }) => `${key} ${count}`).join('、')}）。`, 409);
  return row.restored;
}
