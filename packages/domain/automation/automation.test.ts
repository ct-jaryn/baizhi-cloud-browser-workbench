import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import pg from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal, TaskInput } from '../../contracts/index.ts';
import { SCHEDULE_LOOP_MAX_TOKENS, SCHEDULE_LOOP_MIN_TOKENS } from '../../contracts/schedule-loop.ts';
import { migrate, Repository } from '../../storage/index.ts';
import { nextCronFire, nextIntervalFire, nextRandomPlan, normalizeCadence, normalizeTimezone, parseCron } from './clock.ts';
import { AutomationStore } from './index.ts';
import type { ScheduleDispatch, ScheduleInput, ScheduleModel } from './index.ts';

const iso = (value: number) => new Date(value).toISOString();

test('five-field cron preserves Sunday and day/weekday OR and uses the plan timezone across DST', () => {
  assert.deepEqual([...parseCron('0 9 ? * 0,7').weekday], [0]);
  assert.equal(iso(nextCronFire('0 9 15 * 1', 'Asia/Shanghai', Date.parse('2026-11-08T00:00:00Z'))), '2026-11-09T01:00:00.000Z');
  assert.equal(iso(nextCronFire('0 9 15 * 1', 'Asia/Shanghai', Date.parse('2026-11-14T23:00:00Z'))), '2026-11-15T01:00:00.000Z');
  assert.equal(iso(nextCronFire('0 2 * * *', 'America/New_York', Date.parse('2026-03-08T06:59:00Z'))), '2026-03-09T06:00:00.000Z');
  const fallback = nextCronFire('30 1 * * *', 'America/New_York', Date.parse('2026-11-01T04:00:00Z'));
  assert.equal(iso(fallback), '2026-11-01T05:30:00.000Z');
  assert.equal(iso(nextCronFire('30 1 * * *', 'America/New_York', fallback)), '2026-11-02T06:30:00.000Z');
  assert.throws(() => parseCron('*/0 0 * * *'), { code: 'invalid_schedule' });
  assert.throws(() => nextCronFire('0 0 31 2 *', 'UTC', Date.parse('2026-02-01T00:00:00Z')), { code: 'invalid_schedule' });
  assert.throws(() => normalizeTimezone('+01:00'), { code: 'invalid_schedule' });
  assert.equal(nextIntervalFire(5, 16 * 60_000, 5 * 60_000), 20 * 60_000);
});

test('random daily slots preserve reservations and elapsed spacing across a DST jump', () => {
  const cadence = { kind: 'random', start: '01:30', end: '03:30', count: 4, minGap: 30 } as const;
  assert.deepEqual(normalizeCadence(cadence), cadence);
  const from = Date.parse('2026-03-08T06:00:00Z');
  const initial = nextRandomPlan(cadence, 'America/New_York', from, undefined, false, () => 0);
  assert.deepEqual(initial.times.map(iso), ['2026-03-08T06:30:00.000Z', '2026-03-08T07:00:00.000Z', '2026-03-08T07:30:00.000Z']);
  assert.deepEqual(nextRandomPlan(cadence, 'America/New_York', from, initial, false, () => 1), initial);
  const consumed = nextRandomPlan(cadence, 'America/New_York', initial.times[0], initial, true, () => 1);
  assert.equal(consumed.used, 1);
  assert.deepEqual(consumed.times, initial.times.slice(1));
  assert.deepEqual(normalizeCadence({ ...cadence, start: '1:00', end: '2:00', count: 3 }), { ...cadence, start: '01:00', end: '02:00', count: 3 });
});

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const principal: Principal = { orgId: 'automation-org', actorId: 'operator', role: 'admin' };

async function fixture(t: TestContext, options: ConstructorParameters<typeof AutomationStore>[1] = {}) {
  const schema = `jaryn_automation_${randomUUID().replaceAll('-', '')}`;
  const control = new pg.Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);
  let now = Date.parse('2026-11-16T00:00:00Z');
  const jobs: ScheduleDispatch = (input, actor, client) => repo.createTask(actor, input, client);
  return { pool, repo, jobs, schedules: new AutomationStore(pool, { ...options, now: () => now }),
    advance: (minutes: number) => { now += minutes * 60_000; } };
}

const interval: ScheduleInput = { title: 'Fixture plan', goal: 'Read fixture', timezone: 'Asia/Shanghai', cadence: { kind: 'interval', minutes: 5 } };

test('named modes and pinned models inherit or override per variant and are frozen per queued run', { skip }, async t => {
  const shared = { id: randomUUID(), revision: 3 }, alternate = { id: randomUUID(), revision: 2 };
  const later = { ...shared, revision: 7 };
  const validated: ScheduleModel[] = [];
  const { pool, repo, jobs, schedules, advance } = await fixture(t, { async validateModel(user, model, client) {
    assert.equal(user.orgId, principal.orgId);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM cloud_schedules')).rows[0].n, 1);
    validated.push(model);
  } });
  const variants = [{ title: 'Inherited', goal: 'Observe shared profile' },
    { title: 'Overridden', goal: 'Observe a different profile', taskModeId: 'weibo', model: alternate },
    { title: 'Automatic', goal: 'Read public page', taskModeId: null, model: null }];
  const input = { ...interval, taskModeId: 'toutiao', model: shared, rotation: 'fanout', variants } as const;
  const schedule = await schedules.create(principal, input, 'exact-execution-input');
  assert.deepEqual(validated, [shared, alternate]);
  const first = await schedules.runNow(principal, schedule.id, 'original-trigger', schedule.revision);
  assert.equal(first.taskModeId, 'toutiao');
  assert.deepEqual(first.model, shared);
  const updated = await schedules.update(principal, schedule.id, { ...input, taskModeId: 'douyin', model: later }, schedule.revision);
  assert.equal(updated.taskModeId, 'douyin');
  assert.deepEqual(validated, [shared, alternate, later]);
  assert.equal((await schedules.runNow(principal, schedule.id, 'original-trigger', schedule.revision)).id, first.id);
  await assert.rejects(schedules.runNow(principal, schedule.id, 'stale-confirmation', schedule.revision), { code: 'schedule_changed' });
  const originalRuns = (await schedules.listRuns(principal, schedule.id)).sort((a, b) => a.variant!.index - b.variant!.index);
  assert.deepEqual(originalRuns.map(run => ({ taskModeId: run.taskModeId, model: run.model })), [
    { taskModeId: 'toutiao', model: shared }, { taskModeId: 'weibo', model: alternate }, { taskModeId: undefined, model: undefined },
  ]);
  assert.deepEqual(await schedules.dispatchDue(jobs), { scheduled: 0, dispatched: 3 });
  const { rows: originalJobs } = await pool.query(`SELECT j.payload
    FROM cloud_schedule_runs r JOIN cloud_jobs j ON j.task_id=r.task_id
    WHERE r.schedule_id=$1 AND r.trigger='manual' ORDER BY r.variant_index`, [schedule.id]);
  assert.deepEqual(originalJobs.map(row => row.payload), [
    { taskModeId: 'toutiao', modelId: shared.id, modelRevision: shared.revision },
    { taskModeId: 'weibo', modelId: alternate.id, modelRevision: alternate.revision }, {},
  ]);
  const attempted = await repo.claimJob('fixture-model-failure', 30, 1);
  assert.ok(attempted);
  await repo.completeJob(attempted, { ok: false, code: 'model_connection_changed' }, { failed: true, taskStatus: 'failed' });
  const failed = (await schedules.listRuns(principal, schedule.id)).find(run => run.taskId === attempted.taskId);
  assert.equal(failed?.failureCode, 'model_connection_changed');
  assert.equal(failed?.status, 'dispatched');
  await pool.query("UPDATE cloud_tasks SET status='done' WHERE status<>'failed'");
  advance(5);
  assert.deepEqual(await schedules.dispatchDue(jobs), { scheduled: 1, dispatched: 3 });
  const automatic = (await schedules.listRuns(principal, schedule.id)).find(run => run.trigger === 'automatic' && run.variant?.index === 0);
  assert.equal(automatic?.taskModeId, 'douyin');
  assert.deepEqual(automatic?.model, later);
});

test('a stale binding or retired mode survives unchanged edits and approved retries, while new selections require validation', { skip }, async t => {
  const model = { id: randomUUID(), revision: 4 };
  let active = true, validations = 0;
  const { pool, repo, schedules, jobs } = await fixture(t, { async validateModel(_user, requested) {
    validations++;
    if (!active || requested.id !== model.id) throw new AppError('model_connection_not_found', 'Fixture model unavailable', 404);
  } });
  const input = { ...interval, taskModeId: 'x-post', model };
  const plan = await schedules.create(principal, input, 'origin-key');
  active = false;
  assert.equal((await schedules.create(principal, input, 'origin-key')).id, plan.id);
  await assert.rejects(schedules.create(principal, input, 'new-binding'), { code: 'model_connection_not_found' });
  await assert.rejects(schedules.update(principal, plan.id, { ...input, taskModeId: 'unrecognized-mode' }), { code: 'task_mode_invalid' });
  await pool.query("UPDATE cloud_schedules SET task_mode_id='retired-mode' WHERE id=$1", [plan.id]);
  const updated = await schedules.update(principal, plan.id, { ...interval, title: 'Renamed', enabled: false }, plan.revision);
  assert.equal(updated.taskModeId, 'retired-mode');
  assert.deepEqual(updated.model, model);
  assert.equal(validations, 2);
  const run = await schedules.runNow(principal, plan.id, 'retired-mode-run');
  assert.equal(run.taskModeId, 'retired-mode');
  assert.deepEqual(await schedules.dispatchDue(jobs), { scheduled: 0, dispatched: 0 });
  assert.equal((await schedules.listRuns(principal, plan.id))[0].failureCode, 'task_mode_invalid');
  const cleared = await schedules.update(principal, plan.id, { ...interval, taskModeId: null, model: null }, updated.revision);
  assert.equal(cleared.taskModeId, undefined);
  assert.equal(cleared.model, undefined);
  const task = { title: 'Historical task', goal: 'Read original target', mode: 'agent' as const, idempotencyKey: 'schedule-run:fixture',
    taskModeId: 'x-post' };
  const initial = await repo.createTask(principal, task);
  await pool.query(`UPDATE cloud_jobs SET payload='{"taskModeId":"retired-mode"}'::jsonb WHERE task_id=$1`, [initial.task.id]);
  assert.deepEqual(await repo.createTask(principal, { ...task, taskModeId: 'retired-mode' }), { created: false, task: initial.task });
});

test('a stale variant binding cannot become a new default or be assigned to another variant', { skip }, async t => {
  const model = { id: randomUUID(), revision: 4 };
  let available = true;
  const { schedules } = await fixture(t, { async validateModel() {
    if (!available) throw new AppError('model_unavailable', 'Fixture model unavailable', 409);
  } });
  const variants = [{ title: 'Pinned', goal: 'Observe first', model }, { title: 'Automatic', goal: 'Observe second' }];
  const plan = await schedules.create(principal, { ...interval, variants });
  available = false;
  assert.deepEqual((await schedules.update(principal, plan.id, { ...interval, title: 'Renamed' }, plan.revision)).variants, variants);
  await assert.rejects(schedules.update(principal, plan.id, { ...interval, model }), { code: 'model_unavailable' });
  await assert.rejects(schedules.update(principal, plan.id, { ...interval, variants: [variants[0], { ...variants[1], model }] }),
    { code: 'model_unavailable' });
});

test('durable schedules isolate workspaces, preserve manual timing and skip overlapping runs', { skip }, async t => {
  const { schedules, repo, jobs, advance } = await fixture(t);
  const plan = await schedules.create(principal, interval, 'create-once');
  assert.equal((await schedules.create(principal, interval, 'create-once')).id, plan.id);
  await assert.rejects(schedules.create(principal, { ...interval, goal: 'different' }, 'create-once'), { code: 'idempotency_conflict' });
  assert.equal(await schedules.get({ ...principal, orgId: 'other' }, plan.id), null);
  await assert.rejects(schedules.list({ ...principal, role: 'external' }), { code: 'permission_denied' });
  const manual = await schedules.runNow(principal, plan.id, 'run-once');
  assert.equal((await schedules.runNow(principal, plan.id, 'run-once')).id, manual.id);
  assert.equal((await schedules.runNow(principal, plan.id, 'different-trigger')).status, 'skipped');
  assert.equal((await schedules.get(principal, plan.id))?.nextRunAt, plan.nextRunAt);
  assert.deepEqual(await schedules.dispatchDue(jobs), { scheduled: 0, dispatched: 1 });
  let runs = await schedules.listRuns(principal, plan.id);
  const dispatched = runs.find(run => run.id === manual.id);
  assert.ok(dispatched?.taskId);
  assert.equal(dispatched.taskStatus, 'queued');
  advance(5);
  assert.deepEqual(await schedules.dispatchDue(jobs), { scheduled: 1, dispatched: 0 });
  runs = await schedules.listRuns(principal, plan.id);
  assert.ok(runs.some(run => run.trigger === 'automatic' && run.status === 'skipped'));

  const active = await repo.claimJob('fixture-worker', 30, 1);
  assert.ok(active);
  await repo.completeJob(active, {}, { taskStatus: 'done' });
  advance(5);
  const result = await Promise.all([schedules.dispatchDue(jobs), schedules.dispatchDue(jobs)]);
  assert.equal(result.reduce((count, step) => count + step.dispatched, 0), 1);
  assert.equal((await repo.listTasks(principal)).length, 2);

  const changed = await schedules.update(principal, plan.id, { ...interval, title: 'Renamed' }, plan.revision);
  assert.equal(changed.revision, plan.revision + 1);
  await assert.rejects(schedules.toggle(principal, plan.id, false, plan.revision), { code: 'schedule_changed' });
  const disabled = await schedules.toggle(principal, plan.id, false, changed.revision);
  assert.equal(disabled.nextRunAt, undefined);
  const trash = await schedules.remove(principal, plan.id, disabled.revision);
  assert.ok(trash.deletedAt);
  assert.equal((await schedules.list(principal)).length, 0);
  assert.equal((await schedules.list(principal, { deleted: true })).length, 1);
  const revived = await schedules.restore(principal, plan.id, trash.revision);
  assert.equal(revived.enabled, false);
  assert.equal(revived.deletedAt, undefined);
  assert.equal((await schedules.listRuns(principal, plan.id)).length, 4);
});

test('outbox retries the identical task idempotency key when dispatch has an unknown receipt', { skip }, async t => {
  const { pool, schedules, repo, jobs, advance } = await fixture(t);
  const plan = await schedules.create(principal, interval);
  advance(5);
  assert.deepEqual(await schedules.dispatchDue(async (input, actor) => {
    await jobs(input, actor);
    throw new Error('Injected dropped receipt');
  }), { scheduled: 1, dispatched: 0 });
  await pool.query("UPDATE cloud_schedule_runs SET available_at = clock_timestamp() - interval '1 second'");
  const failed = (await schedules.listRuns(principal, plan.id))[0];
  assert.equal(failed.status, 'queued');
  assert.equal(failed.failureCode, 'dispatch_unconfirmed');
  assert.deepEqual(await schedules.dispatchDue(jobs), { scheduled: 0, dispatched: 1 });
  const finished = (await schedules.listRuns(principal, plan.id))[0];
  assert.equal(finished.id, failed.id);
  assert.equal(finished.taskId, (await repo.listTasks(principal))[0].id);
  assert.equal((await repo.listTasks(principal)).length, 1);

  const window = await schedules.create(principal, { ...interval, title: 'Window', cadence: { kind: 'random', start: '08:10', end: '08:11', count: 1, minGap: 1 } });
  advance(20);
  await schedules.dispatchDue(jobs);
  const missed = (await schedules.listRuns(principal, window.id))[0];
  assert.equal(missed.status, 'skipped');
  assert.equal(missed.failureCode, 'schedule_window_elapsed');
  assert.match((await schedules.get(principal, window.id))!.nextRunAt!, /^2026-11-17T00:1[01]:00/);
});

const variants = [
  { title: 'First', goal: 'Run first', profileId: 'specific-profile' },
  { title: 'Second', goal: 'Run second', egressLineId: 'specific-egress' },
  { title: 'Third', goal: 'Run third' },
];

test('ordered variants persist their payload through edits and await terminal browser cleanup', { skip }, async t => {
  const { pool, schedules, repo, jobs, advance } = await fixture(t);
  const input = { ...interval, profileId: 'default-profile', egressLineId: 'default-egress', variants };
  await assert.rejects(schedules.create(principal, { ...interval, variants: variants.slice(0, 1) }), { code: 'invalid_schedule' });
  await assert.rejects(schedules.create(principal, { ...interval, variants: Array(9).fill(variants[0]) }), { code: 'invalid_schedule' });
  const plan = await schedules.create(principal, input);
  assert.equal(plan.rotation, 'ordered');
  const first = await schedules.runNow(principal, plan.id, 'first');
  assert.deepEqual(first.variant, { index: 0, title: 'First' });
  assert.equal((await schedules.runNow(principal, plan.id, 'first')).id, first.id);

  let initialPayload: TaskInput | undefined;
  assert.deepEqual(await schedules.dispatchDue(async (payload, actor) => {
    initialPayload = payload;
    await jobs(payload, actor);
    throw new Error('Injected dropped receipt');
  }), { scheduled: 0, dispatched: 0 });
  const edited = await schedules.update(principal, plan.id, { ...interval, title: 'Renamed plan', profileId: 'new-default' }, plan.revision);
  assert.deepEqual(edited.variants, variants);
  await pool.query("UPDATE cloud_schedule_runs SET available_at = clock_timestamp() - interval '1 second'");
  assert.deepEqual(await schedules.dispatchDue(async (payload, actor) => {
    assert.deepEqual(payload, initialPayload);
    assert.deepEqual(payload, { title: 'First', goal: 'Run first', profileId: 'specific-profile',
      egressLineId: 'default-egress', mode: 'agent', idempotencyKey: `schedule-run:${first.id}` });
    return jobs(payload, actor);
  }), { scheduled: 0, dispatched: 1 });
  assert.equal((await repo.listTasks(principal)).length, 1);
  const active = await repo.claimJob('fixture-worker', 30, 1);
  assert.ok(active);
  assert.ok(await repo.reserveBrowser(active, 100, 60));
  await repo.updateBrowser(active, { status: 'ready', sessionId: 'fixture-session' });
  await repo.completeJob(active, {}, { taskStatus: 'done' });
  advance(5);
  assert.deepEqual(await schedules.dispatchDue(jobs), { scheduled: 1, dispatched: 0 });
  const skipped = (await schedules.listRuns(principal, plan.id)).find(run => run.trigger === 'automatic');
  assert.equal(skipped?.failureCode, 'schedule_active');
  assert.equal(skipped?.variant, undefined);
  const cleanup = await repo.claimJob('fixture-worker', 30, 1);
  assert.equal(cleanup?.kind, 'close');
  assert.ok(cleanup);
  await repo.updateBrowser(cleanup, { status: 'released' });
  await repo.completeJob(cleanup, {});
  assert.deepEqual((await schedules.runNow(principal, plan.id, 'second')).variant, { index: 1, title: 'Second' });
  const cleared = await schedules.update(principal, plan.id, { ...interval, variants: null }, edited.revision);
  assert.equal(cleared.variants, undefined);
  assert.equal(cleared.rotation, undefined);
  assert.deepEqual((await schedules.listRuns(principal, plan.id)).find(run => run.id === first.id)?.variant, first.variant);
});

test('random rotation consumes each variant once per cycle across store restarts', { skip }, async t => {
  const { pool, schedules, repo, jobs } = await fixture(t);
  const plan = await schedules.create(principal, { ...interval, enabled: false, variants, rotation: 'random' });
  const indexes: number[] = [];
  for (let i = 0; i < 6; i++) {
    const restarted = new AutomationStore(pool);
    const run = await restarted.runNow(principal, plan.id, `random-${i}`);
    assert.ok(run.variant);
    indexes.push(run.variant.index);
    assert.deepEqual(await restarted.dispatchDue(jobs), { scheduled: 0, dispatched: 1 });
    const active = await repo.claimJob('fixture-worker', 30, 1);
    assert.ok(active);
    await repo.completeJob(active, {}, { taskStatus: 'done' });
  }
  assert.deepEqual(indexes.slice(0, 3).sort(), [0, 1, 2]);
  assert.deepEqual(indexes.slice(3).sort(), [0, 1, 2]);
  assert.notEqual(indexes[2], indexes[3]);
});

test('fanout registrations are atomic and all members must close before the next trigger', { skip }, async t => {
  const { pool, schedules, repo, jobs, advance } = await fixture(t);
  const plan = await schedules.create(principal, { ...interval, variants, rotation: 'fanout' });
  const requests = await Promise.all([schedules.runNow(principal, plan.id, 'batch'), schedules.runNow(principal, plan.id, 'batch')]);
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(requests[0].batch, { id: requests[0].id, size: 3 });
  const runs = await schedules.listRuns(principal, plan.id);
  assert.equal(runs.length, 3);
  assert.ok(runs.every(run => run.batch?.id === requests[0].id && run.batch.size === 3));
  assert.deepEqual(runs.map(run => run.variant?.index).sort(), [0, 1, 2]);
  assert.deepEqual(await schedules.dispatchDue(async (payload, actor) => {
    const made = await jobs(payload, actor);
    if (payload.title === 'Second') throw new Error('Injected dropped receipt');
    return made;
  }), { scheduled: 0, dispatched: 2 });
  assert.equal((await repo.listTasks(principal)).length, 3);
  await pool.query("UPDATE cloud_schedule_runs SET available_at = clock_timestamp() - interval '1 second'");
  assert.deepEqual(await schedules.dispatchDue(jobs), { scheduled: 0, dispatched: 1 });
  const linked = await schedules.listRuns(principal, plan.id);
  assert.equal(new Set(linked.map(run => run.taskId)).size, 3);

  for (let i = 0; i < 2; i++) {
    const active = await repo.claimJob('fixture-worker', 30, 1);
    assert.ok(active);
    await repo.completeJob(active, {}, { taskStatus: 'done' });
  }
  advance(5);
  assert.deepEqual(await schedules.dispatchDue(jobs), { scheduled: 1, dispatched: 0 });
  const skipped = (await schedules.listRuns(principal, plan.id)).find(run => run.trigger === 'automatic');
  assert.equal(skipped?.failureCode, 'schedule_active');
  assert.equal(skipped?.batch, undefined);
  const last = await repo.claimJob('fixture-worker', 30, 1);
  assert.ok(last);
  await repo.completeJob(last, {}, { taskStatus: 'done' });
  advance(5);
  assert.deepEqual(await schedules.dispatchDue(jobs), { scheduled: 1, dispatched: 3 });
  assert.equal((await repo.listTasks(principal)).length, 6);
});

const loopPlan: ScheduleInput = { ...interval, taskModeId: 'douyin', loopTokenBudget: SCHEDULE_LOOP_MIN_TOKENS };

test('single Douyin runs freeze source and budget through edits, duplicate workers and browser cleanup', { skip }, async t => {
  const { pool, schedules, repo, jobs, advance } = await fixture(t);
  await assert.rejects(schedules.create(principal, { ...loopPlan, taskModeId: 'weibo' }), { code: 'schedule_loop_invalid' });
  await assert.rejects(schedules.create(principal, { ...loopPlan, loopTokenBudget: 9999 }), { code: 'schedule_loop_invalid' });
  await assert.rejects(schedules.create(principal, { ...loopPlan, variants }), { code: 'schedule_loop_invalid' });
  const schedule = await schedules.create(principal, loopPlan, 'loop-plan');
  const queued = await schedules.runNow(principal, schedule.id, 'frozen-run');
  assert.equal(queued.loopTokenBudget, SCHEDULE_LOOP_MIN_TOKENS);
  const renamed = await schedules.update(principal, schedule.id, { ...interval, title: 'Renamed loop' }, schedule.revision);
  assert.equal(renamed.loopTokenBudget, SCHEDULE_LOOP_MIN_TOKENS);
  const edited = await schedules.update(principal, schedule.id,
    { ...loopPlan, loopTokenBudget: SCHEDULE_LOOP_MAX_TOKENS }, renamed.revision);
  assert.equal(edited.loopTokenBudget, SCHEDULE_LOOP_MAX_TOKENS);
  const frozen = { scheduleId: schedule.id, runId: queued.id, tokenBudget: SCHEDULE_LOOP_MIN_TOKENS,
    trigger: 'manual', revision: schedule.revision } as const;
  let calls = 0;
  const dispatch: ScheduleDispatch = (input, actor, client) => {
    assert.ok(client);
    calls++;
    assert.deepEqual(input.scheduleLoop, frozen);
    return jobs(input, actor, client);
  };
  const outcomes = await Promise.all([schedules.dispatchDue(dispatch), schedules.dispatchDue(dispatch)]);
  assert.equal(outcomes[0].dispatched + outcomes[1].dispatched, 1);
  assert.equal(calls, 1);
  const assigned = await repo.claimJob('loop-worker', 30, 1);
  assert.ok(assigned);
  assert.deepEqual(assigned.payload.scheduleLoop, frozen);
  assert.equal(await schedules.loopActive(assigned, frozen), true);
  assert.equal(await schedules.loopActive({ ...assigned, orgId: 'foreign-workspace' }, frozen), false);
  assert.equal(await schedules.loopActive({ ...assigned, fence: assigned.fence + 1 }, frozen), false);
  assert.equal(await schedules.loopActive(assigned, { ...frozen, tokenBudget: SCHEDULE_LOOP_MAX_TOKENS }), false);
  assert.equal(await schedules.pauseIdleLoop(assigned, frozen), false);
  const skipped = await schedules.runNow(principal, schedule.id, 'active-loop');
  assert.equal(skipped.failureCode, 'schedule_active');
  assert.equal(skipped.loopTokenBudget, undefined);
  assert.deepEqual(await schedules.runNow(principal, schedule.id, 'active-loop'), skipped);

  const cleared = await schedules.update(principal, schedule.id, { ...loopPlan, loopTokenBudget: null }, edited.revision);
  assert.equal(cleared.loopTokenBudget, undefined);
  assert.equal(await schedules.loopActive(assigned, frozen), true);
  assert.ok(await repo.reserveBrowser(assigned, 5, 90));
  const disabled = await schedules.toggle(principal, schedule.id, false, cleared.revision);
  await schedules.toggle(principal, schedule.id, true, disabled.revision);
  assert.equal(await schedules.loopActive(assigned, frozen), false);
  assert.equal((await schedules.runNow(principal, schedule.id, 'frozen-run')).id, queued.id);
  await repo.completeJob(assigned, {}, { taskStatus: 'done' });
  advance(5);
  assert.deepEqual(await schedules.dispatchDue(jobs), { scheduled: 1, dispatched: 0 });
  const newest = (await schedules.listRuns(principal, schedule.id))[0];
  assert.equal(newest.failureCode, 'schedule_active');
  assert.equal((await repo.listTasks(principal)).length, 1);
  assert.equal((await pool.query('SELECT stop_requested_at IS NOT NULL AS stopped FROM cloud_schedule_runs WHERE id=$1',
    [queued.id])).rows[0].stopped, true);
});

test('loop dispatch rolls back task creation, and disable cancels attempted or leased runs without changing manual one-round behavior', { skip }, async t => {
  const { pool, schedules, repo, jobs } = await fixture(t);
  const plan = await schedules.create(principal, loopPlan);
  const first = await schedules.runNow(principal, plan.id, 'rollback');
  assert.deepEqual(await schedules.dispatchDue(async (input, operator, client) => {
    assert.ok(client);
    await jobs(input, operator, client);
    throw new Error('Injected failure after creating task inside transaction');
  }), { scheduled: 0, dispatched: 0 });
  assert.deepEqual(await repo.listTasks(principal), []);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM cloud_jobs')).rows[0].n, 0);
  assert.equal((await schedules.listRuns(principal, plan.id))[0].failureCode, 'dispatch_unconfirmed');
  const disabled = await schedules.toggle(principal, plan.id, false, plan.revision);
  assert.equal((await schedules.runNow(principal, plan.id, 'rollback')).id, first.id);
  const cancelled = (await schedules.listRuns(principal, plan.id))[0];
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.failureCode, 'schedule_disabled');
  assert.deepEqual(await schedules.dispatchDue(jobs), { scheduled: 0, dispatched: 0 });

  const single = await schedules.runNow(principal, plan.id, 'disabled-single');
  assert.equal(single.loopTokenBudget, undefined);
  assert.deepEqual(await schedules.dispatchDue((input, actor, client) => {
    assert.equal(client, undefined);
    assert.equal(input.scheduleLoop, undefined);
    return jobs(input, actor);
  }), { scheduled: 0, dispatched: 1 });
  const rebooted = await schedules.toggle(principal, plan.id, true, disabled.revision);
  const solo = await repo.claimJob('normal-worker', 30, 1);
  assert.ok(solo);
  await repo.completeJob(solo, {}, { taskStatus: 'done' });
  const leased = await schedules.runNow(principal, rebooted.id, 'leased');
  await pool.query(`UPDATE cloud_schedule_runs SET status='dispatching',dispatch_attempt=1,
    dispatch_lease=$2,dispatch_until=clock_timestamp()+interval '45 seconds' WHERE id=$1`, [leased.id, randomUUID()]);
  await schedules.remove(principal, rebooted.id, rebooted.revision);
  const deleted = (await schedules.listRuns(principal, rebooted.id)).find(item => item.id === leased.id);
  assert.equal(deleted?.status, 'cancelled');
  assert.equal(deleted?.failureCode, 'schedule_deleted');
});

test('idle loop stopping is fenced to the live original job and exact plan revision', { skip }, async t => {
  const { pool, schedules, repo, jobs, advance } = await fixture(t);
  const plan = await schedules.create(principal, loopPlan);
  advance(5);
  assert.deepEqual(await schedules.dispatchDue(jobs), { scheduled: 1, dispatched: 1 });
  const original = (await schedules.listRuns(principal, plan.id))[0];
  const job = await repo.claimJob('idle-worker', 30, 1);
  assert.ok(job);
  const loop = { scheduleId: plan.id, runId: original.id, tokenBudget: SCHEDULE_LOOP_MIN_TOKENS,
    trigger: 'automatic', revision: plan.revision } as const;
  assert.deepEqual(job.payload.scheduleLoop, loop);
  assert.equal(await schedules.pauseIdleLoop({ ...job, workerId: 'obsolete' }, loop), false);
  assert.equal(await schedules.pauseIdleLoop(job, { ...loop, runId: randomUUID() }), false);
  assert.equal(await schedules.pauseIdleLoop(job, loop), true);
  assert.equal(await schedules.pauseIdleLoop(job, loop), false);
  const stopped = (await schedules.get(principal, plan.id))!;
  assert.equal(stopped.enabled, false);
  assert.equal(stopped.nextRunAt, undefined);
  assert.equal(stopped.revision, plan.revision + 1);
  await schedules.toggle(principal, plan.id, true, stopped.revision);
  assert.equal(await schedules.loopActive(job, loop), false);

  const secondPlan = await schedules.create(principal, loopPlan);
  const secondRun = await schedules.runNow(principal, secondPlan.id, 'manually-stopped');
  await schedules.dispatchDue(jobs);
  const secondJob = await repo.claimJob('stop-worker', 30, 1);
  assert.ok(secondJob);
  const secondLoop = { ...loop, scheduleId: secondPlan.id, runId: secondRun.id, trigger: 'manual' } as const;
  assert.equal(await schedules.loopActive(secondJob, secondLoop), true);
  const closing = await pool.connect();
  let pendingPause: Promise<boolean> | undefined;
  let waitingForTask = false;
  try {
    await closing.query('BEGIN');
    await closing.query('SELECT id FROM cloud_tasks WHERE id=$1 FOR UPDATE', [secondJob.taskId]);
    await closing.query(`INSERT INTO cloud_jobs (id,task_id,request_id,kind,payload)
      VALUES ($1,$2,'manual-stop','close','{"status":"cancelled"}')`, [randomUUID(), secondJob.taskId]);
    pendingPause = schedules.pauseIdleLoop(secondJob, secondLoop);
    for (let attempt = 0; attempt < 30; attempt++) {
      try { await pool.query('SELECT id FROM cloud_schedules WHERE id=$1 FOR UPDATE NOWAIT', [secondPlan.id]); }
      catch (error) {
        if ((error as { code?: string }).code !== '55P03') throw error;
        waitingForTask = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await closing.query('COMMIT');
  } catch (error) {
    await closing.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { closing.release(); }
  assert.equal(await pendingPause, false);
  assert.equal(waitingForTask, true);
  assert.equal(await schedules.loopActive(secondJob, secondLoop), false);
  assert.equal((await schedules.get(principal, secondPlan.id))!.enabled, true);
});
