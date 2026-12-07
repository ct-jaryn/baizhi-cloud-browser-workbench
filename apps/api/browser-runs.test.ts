import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import type { BrowserStatus, Principal } from '../../packages/contracts/index.ts';
import { OperationsStore } from '../../packages/domain/operations/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { browserRuns } from './browser-runs.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const owner: Principal = { orgId: 'run-listing-fixture', actorId: 'owner', role: 'external' };
const admin: Principal = { ...owner, actorId: 'admin', role: 'admin' };
const peer: Principal = { ...owner, actorId: 'peer' };
const other: Principal = { ...admin, orgId: 'run-listing-other' };
const route = (suffix = '') => new URL('/api/browser/runs' + suffix, 'http://127.0.0.1');

test('run listing validates scope, cursor, query and status before calling the repository', async () => {
  const calls: Parameters<Repository['listBrowserRuns']>[] = [];
  const repo = { async listBrowserRuns(...args: Parameters<Repository['listBrowserRuns']>) {
    calls.push(args);
    return { runs: [] };
  } };
  const atLimit = 'x'.repeat(180);
  assert.deepEqual(await browserRuns(repo, owner, route()), { runs: [] });
  assert.deepEqual(await browserRuns(repo, owner, route('?scope=history&cursor=v1.fixture')), { runs: [] });
  assert.deepEqual(await browserRuns(repo, admin, route('?scope=review')), { runs: [] });
  assert.deepEqual(await browserRuns(repo, owner, route('?q=%20' + atLimit + '%20&status=starting')), { runs: [] });
  assert.deepEqual(await browserRuns(repo, owner, route('?scope=history&cursor=v1.fixture&q=%20Case%20&status=released')), { runs: [] });
  assert.deepEqual(await browserRuns(repo, admin, route('?scope=review&q=Review&status=release_pending')), { runs: [] });
  assert.deepEqual(await browserRuns(repo, owner, route('?q=%20%20&status=all')), { runs: [] });
  assert.throws(() => browserRuns(repo, owner, route('?scope=review&q=Review')), { code:'permission_denied', status:403 });
  for (const invalid of ['?scope=bad', '?scope=', '?scope=current&cursor=key', '?cursor=key', '?scope=history&scope=history',
    '?scope=history&cursor=one&cursor=one', '?q=one&q=two', '?status=ready&status=failed', '?orgId=other',
    '?scope=history&limit=999', '?q=' + 'x'.repeat(181), '?q=%01', '?status=unknown',
    '?scope=current&status=failed', '?scope=history&status=ready', '?scope=review&status=ready']) {
    assert.throws(() => browserRuns(repo, owner, route(invalid)), { code:'invalid_args', status:400 });
  }
  assert.throws(() => browserRuns(repo, admin, route('?scope=review&cursor=v1.fixture')), { code:'invalid_args', status:400 });
  const malformedUnicode = { searchParams: {
    *keys() { yield 'q'; },
    get(name: string) { return name === 'q' ? '\ud800' : null; },
    getAll(name: string) { return name === 'q' ? ['\ud800'] : []; },
  } } as unknown as URL;
  assert.throws(() => browserRuns(repo, owner, malformedUnicode), { code:'invalid_args', status:400 });
  assert.deepEqual(calls, [[owner,{scope:'current',cursor:undefined}], [owner,{scope:'history',cursor:'v1.fixture'}],
    [admin,{scope:'review',cursor:undefined}],
    [owner,{scope:'current',cursor:undefined,query:atLimit,status:'starting'}],
    [owner,{scope:'history',cursor:'v1.fixture',query:'Case',status:'released'}],
    [admin,{scope:'review',cursor:undefined,query:'Review',status:'release_pending'}],
    [owner,{scope:'current',cursor:undefined}]]);
});

test('admin review lists only same-workspace uncertain reserved creates with a minimal whitelisted receipt', {
  skip: connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置',
}, async t => {
  const schema = 'browser_run_review_' + randomUUID().replaceAll('-', '');
  const postgres = new Pool({ connectionString });
  await postgres.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options:'-c search_path=' + schema });
  t.after(async () => {
    await pool.end();
    try { await postgres.query(`DROP SCHEMA ${schema} CASCADE`); }
    finally { await postgres.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);
  const id = (index: number) => 'c9957f97-21ab-408e-8b74-' + String(index).padStart(12,'0');
  const createdAt = (day: number) => `2026-11-${String(day).padStart(2,'0')}T03:00:00.123Z`;
  const originalCreateKey = randomUUID();
  const createKeyFor12 = randomUUID();
  const add = async (index: number, options: {
    principal?: Principal; status?: BrowserStatus; slot?: number | null; sessionId?: string | null;
    createDispatched?: boolean; createChecks?: number; reservedAt?: string; createKey?: string; maxSeconds?: number;
    profileId?: string | null; egressLineId?: string | null;
  } = {}) => {
    const principal = options.principal ?? owner;
    const status = options.status ?? 'release_pending';
    const slot = options.slot === undefined ? index : options.slot;
    const reservedAt = options.reservedAt ?? createdAt(18);
    await pool.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,status,created_at,updated_at)
      VALUES ($1,$2,$3,$1::uuid::text,'Review task','Private task goal','external','running',$4,$4)`,
    [id(index), principal.orgId, principal.actorId, reservedAt]);
    await pool.query(`INSERT INTO cloud_browser_runs
      (task_id,slot,status,create_key,max_seconds,profile_id,egress_line_id,session_id,create_dispatched,create_checks,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id(index), slot, status, options.createKey ?? randomUUID(), options.maxSeconds ?? 60, options.profileId ?? null,
      options.egressLineId ?? null, options.sessionId ?? null,
      options.createDispatched ?? true, options.createChecks ?? 1, reservedAt]);
  };
  const addEvent = async (index: number, created: string, type = 'browser.create_unconfirmed', data: unknown = {}) => {
    await pool.query('INSERT INTO cloud_task_events (task_id,type,data,created_at) VALUES ($1,$2,$3,$4)',
      [id(index), type, JSON.stringify(data), created]);
  };
  const addClose = async (index: number, status: 'queued' | 'running' | 'done') => {
    await pool.query(`INSERT INTO cloud_jobs (id,task_id,kind,request_id,payload,status)
      VALUES (gen_random_uuid(),$1,'close',$2,'{"status":"cancelled"}'::jsonb,$3)`, [id(index), `close-${index}`, status]);
  };

  // A dispatch event records only when the request was prepared. A later
  // attempt with no HTTP receipt must not erase the prior safe response ID.
  await add(1, { status:'release_pending', createChecks:2, reservedAt:createdAt(17), createKey:originalCreateKey,
    maxSeconds:420, profileId:'private-profile-marker', egressLineId:'private-egress-marker' });
  await addEvent(1, '2026-11-18T03:00:00.050Z', 'browser.create_dispatched', {
    raw:'private-dispatch-marker',
  });
  await addEvent(1, '2026-11-18T03:01:00.111Z', 'browser.create_unconfirmed', {
    code:'cloud_browser_create_unknown', providerRequestId:'req-8a1b2c3d', providerHttpStatus:503,
  });
  await addEvent(1, '2026-11-18T03:02:00.050Z', 'browser.create_dispatched', {
    raw:'latest-private-dispatch-marker',
  });
  await addEvent(1, '2026-11-18T03:03:00.222Z', 'browser.create_unconfirmed', {
    code:'cloud_browser_create_unknown', raw:'latest-private-event-marker',
  });
  await addEvent(1, '2026-11-18T03:04:00.333Z', 'browser.release_pending', { raw:'later-non-create-marker' });
  await addClose(1, 'queued');

  // Eligible by status alone, with no uncertainty event and no active close.
  await add(2, { status:'release_pending', reservedAt:createdAt(16) });
  await addClose(2, 'done');

  // A peer actor in the same workspace is visible to the workspace admin.
  await add(3, { principal:peer, status:'starting', createChecks:1, reservedAt:createdAt(15) });
  await addEvent(3, '2026-11-18T04:01:00.444Z', 'browser.create_unconfirmed', { raw:'running-close-secret' });
  await addClose(3, 'running');

  // Ordinary startup, a session already associated with the reservation,
  // released/unoccupied state, and an undispatched reservation are excluded.
  await add(4, { status:'starting', reservedAt:createdAt(14) });
  await add(5, { status:'release_pending', sessionId:'private-associated-provider-session', reservedAt:createdAt(13) });
  await addEvent(5, '2026-11-18T05:01:00.555Z');
  await add(6, { status:'released', slot:null, reservedAt:createdAt(12) });
  await addEvent(6, '2026-11-18T06:01:00.666Z');
  await add(7, { status:'starting', createDispatched:false, reservedAt:createdAt(11) });
  await addEvent(7, '2026-11-18T06:02:00.666Z');
  await add(8, { principal:other, status:'release_pending', reservedAt:createdAt(10) });
  await addEvent(8, '2026-11-18T07:01:00.777Z');

  // Provider request IDs are tokens, not URLs, credentials, or a replayable
  // copy of the original create key. Invalid candidates must not project.
  for (const [index, providerRequestId] of [
    [9, 'https://provider.example/request/secret'],
    [10, 'request id with spaces'],
    [11, 'Bearer sk_fixture-secret'],
    [12, createKeyFor12],
    [13, 'req-trailing-line\n'],
  ] as const) {
    await add(index, { status:'release_pending', reservedAt:createdAt(18), ...(index === 12 ? { createKey:createKeyFor12 } : {}) });
    await addEvent(index, `2026-11-18T08:0${index - 9}:00.111Z`, 'browser.create_unconfirmed', {
      code:'cloud_browser_create_unknown', providerRequestId, providerHttpStatus:502,
    });
  }

  const result = await browserRuns(repo, admin, route('?scope=review'));
  assert.equal(result.nextCursor, undefined);
  assert.deepEqual(result.runs.map(run => run.id), [id(3), id(2), id(1), id(9), id(10), id(11), id(12), id(13)]);
  assert.deepEqual(result.runs.toReversed(), [
    ...[13,12,11,10,9].map(index => ({ id:id(index), title:'Review task', browser:{ status:'release_pending' as const }, review:{
      reservedAt:createdAt(18), createChecks:1, maxSeconds:60,
      lastUnconfirmedAt:`2026-11-18T08:0${index - 9}:00.111Z`,
    } })),
    { id:id(1), title:'Review task', browser:{ status:'release_pending' }, review:{
      reservedAt:createdAt(17), createChecks:2, maxSeconds:420, lastDispatchRecordedAt:'2026-11-18T03:02:00.050Z',
      lastUnconfirmedAt:'2026-11-18T03:03:00.222Z',
      providerRequest:{ id:'req-8a1b2c3d', receivedAt:'2026-11-18T03:01:00.111Z', httpStatus:503 }, closeStatus:'queued',
    } },
    { id:id(2), title:'Review task', browser:{ status:'release_pending' }, review:{ reservedAt:createdAt(16), createChecks:1, maxSeconds:60 } },
    { id:id(3), title:'Review task', browser:{ status:'starting' }, review:{
      reservedAt:createdAt(15), createChecks:1, maxSeconds:60,
      lastUnconfirmedAt:'2026-11-18T04:01:00.444Z', closeStatus:'running',
    } },
  ]);
  const serializedReview = JSON.stringify(result);
  assert.doesNotMatch(serializedReview, /create_key|createKey|private-provider-run-marker|private-associated-provider-session|private-event-body-marker|private-dispatch-marker|latest-private-event-marker|latest-private-dispatch-marker|later-non-create-marker|providerRunId|session_id|goal|raw|private-profile-marker|private-egress-marker|sk_fixture-secret/);
  assert.ok(!serializedReview.includes(originalCreateKey));
  assert.ok(!serializedReview.includes(createKeyFor12));
  const current = await browserRuns(repo, admin, route('?scope=current'));
  assert.ok(current.runs.some(run => run.id === id(1) && !run.review));
  assert.doesNotMatch(JSON.stringify(current), /providerRequest|lastDispatchRecordedAt|req-8a1b2c3d/);
  const adminEvents = await repo.listEvents(admin, id(1));
  const serializedAdminEvents = JSON.stringify(adminEvents);
  assert.doesNotMatch(serializedAdminEvents, /providerRequestId|providerHttpStatus|req-8a1b2c3d|browser.create_dispatched/);
  const audit = await new OperationsStore(pool).listAudit(admin, { source:'task' });
  assert.ok(audit.items.some(item => item.action === 'browser.create_unconfirmed'));
  assert.doesNotMatch(JSON.stringify(audit), /providerRequestId|providerHttpStatus|req-8a1b2c3d|browser.create_dispatched/);
  const toolEvents = await repo.listExternalEvents(owner, id(1));
  const serializedToolEvents = JSON.stringify(toolEvents);
  assert.doesNotMatch(serializedToolEvents, /providerRequestId|providerHttpStatus|req-8a1b2c3d|private-profile-marker|private-egress-marker|browser.create_dispatched|private-dispatch-marker|latest-private-dispatch-marker|latest-private-event-marker|later-non-create-marker|providerRunId/);
  assert.ok(!serializedToolEvents.includes(originalCreateKey));
  await assert.rejects(repo.listBrowserRuns(owner, { scope:'review' }), { code:'permission_denied', status:403 });
  assert.throws(() => browserRuns(repo, peer, route('?scope=review')), { code:'permission_denied', status:403 });
  assert.throws(() => browserRuns(repo, owner, route('?scope=review&q=review&status=starting')),
    { code:'permission_denied', status:403 });
  assert.deepEqual((await browserRuns(repo, admin, route('?scope=review&q=REVIEW&status=starting'))).runs.map(run => run.id), [id(3)]);
  assert.deepEqual((await browserRuns(repo, other, route('?scope=review'))).runs.map(run => run.id), [id(8)]);
  const capacityBefore = await repo.capacity();
  await pool.query('UPDATE cloud_browser_runs SET session_id=$2 WHERE task_id=$1', [id(1), 'associated-provider-session']);
  assert.deepEqual((await browserRuns(repo, admin, route('?scope=review'))).runs.map(run => run.id), [id(3), id(2), id(9), id(10), id(11), id(12), id(13)]);
  assert.deepEqual(await repo.capacity(), capacityBefore);
});

test('browser runs preserve original capacity and scoped history independently of newer task activity', {
  skip: connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置',
}, async t => {
  const schema = 'browser_run_listing_' + randomUUID().replaceAll('-', '');
  const postgres = new Pool({ connectionString });
  await postgres.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options:'-c search_path=' + schema });
  t.after(async () => {
    await pool.end();
    try { await postgres.query(`DROP SCHEMA ${schema} CASCADE`); }
    finally { await postgres.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);
  const id = (index: number) => 'b9957f97-21ab-408e-8b74-' + String(index).padStart(12,'0');
  const early = '2026-11-17T03:00:00.123455Z', close = '2026-11-17T03:00:00.123456Z', nearby = '2026-11-17T03:00:00.123457Z';
  const add = async (principal: Principal, key: number, status: BrowserStatus, slot: number | null, created: string, title = 'Task') => {
    await pool.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,status,created_at,updated_at)
      VALUES ($1,$2,$3,$1::uuid::text,$4,'Fixture','external',$5,$6,$6)`,
    [id(key), principal.orgId, principal.actorId, title, ['released','failed'].includes(status) ? 'done' : 'running', created]);
    await pool.query(`INSERT INTO cloud_browser_runs (task_id,slot,status,create_key,max_seconds,session_id,created_at)
      VALUES ($1,$2,$3,$4,60,$5,$6)`, [id(key), slot, status, randomUUID(), 'provider-session-private-' + key, created]);
  };
  await add(owner, 1, 'ready', 1, early);
  await add(owner, 2, 'release_pending', 2, early);
  await add(peer, 3, 'ready', 3, early);
  await add(other, 4, 'ready', 4, early);
  await add(owner, 5, 'starting', 5, nearby, 'Current Alpha');
  await add(owner, 6, 'stopping', 6, nearby, 'Current Beta');
  await pool.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,status,updated_at)
    SELECT gen_random_uuid(),$1,$2,'newer-'||i,'Queued task','Fixture','external','queued','2026-11-18T03:00:00Z'::timestamptz
    FROM generate_series(1,100) AS s(i)`, [owner.orgId, owner.actorId]);
  assert.equal((await repo.listTasks(owner)).some(task => task.browser), false);
  const current = await browserRuns(repo, owner, route());
  assert.deepEqual(current.runs, [
    { id:id(6), title:'Current Beta', browser:{ status:'stopping' } },
    { id:id(5), title:'Current Alpha', browser:{ status:'starting' } },
    { id:id(2), title:'Task', browser:{ status:'release_pending' } },
    { id:id(1), title:'Task', browser:{ status:'ready' } },
  ]);
  assert.equal(current.nextCursor, undefined);
  assert.doesNotMatch(JSON.stringify(current), /provider-session-private|create_key|session_id|worker_id|goal|summary/);
  assert.deepEqual((await browserRuns(repo, owner, route('?q=%20aLpHa%20&status=starting'))).runs.map(task => task.id), [id(5)]);
  assert.deepEqual((await browserRuns(repo, owner, route('?status=ready'))).runs.map(task => task.id), [id(1)]);
  assert.deepEqual((await browserRuns(repo, owner, route('?status=release_pending'))).runs.map(task => task.id), [id(2)]);
  assert.deepEqual((await browserRuns(repo, owner, route('?status=stopping'))).runs.map(task => task.id), [id(6)]);
  assert.deepEqual((await browserRuns(repo, owner, route('?q=task&status=ready'))).runs.map(task => task.id), [id(1)]);
  assert.deepEqual((await browserRuns(repo, other, route('?q=task&status=ready'))).runs.map(task => task.id), [id(4)]);
  assert.deepEqual((await browserRuns(repo, owner, route('?q=alpha&scope=history'))).runs, []);
  assert.deepEqual((await browserRuns(repo, admin, route())).runs.map(task => task.id), [id(6),id(5),id(3),id(2),id(1)]);
  assert.deepEqual((await browserRuns(repo, other, route())).runs.map(task => task.id), [id(4)]);
  const capacityBeforeHistory = await repo.capacity();
  assert.equal(capacityBeforeHistory.used, 6);
  assert.ok(capacityBeforeHistory.used <= capacityBeforeHistory.limit);

  for (let key = 100; key < 200; key++) {
    const title = key === 100 ? 'Older literal 100%_Needle'
      : key === 101 ? 'Wildcard near miss 100ZZNeedle'
        : key === 102 ? 'Another literal 100%_Needle'
          : key === 150 ? `Exact UUID ${id(150)}`
            : key === 151 ? `Title containing ${id(150)}` : `History ${key}`;
    const status: BrowserStatus = key === 102 ? 'failed' : key % 2 ? 'failed' : 'released';
    await add(owner, key, status, null, close, title);
  }
  await add(peer, 200, 'released', null, nearby);
  await add(other, 201, 'released', null, nearby);
  const first = await browserRuns(repo, owner, route('?scope=history'));
  assert.ok(first.nextCursor);
  assert.equal(first.runs.length, 50);
  assert.deepEqual(first.runs.map(task => task.id), Array.from({ length:50 }, (_, index) => id(199 - index)));
  assert.ok(first.runs.every(task => task.browser?.status === 'released' || task.browser?.status === 'failed'));
  assert.equal((await repo.capacity()).used, capacityBeforeHistory.used, 'history rows do not consume one of the 100 active slots');
  await pool.query('UPDATE cloud_tasks SET updated_at=clock_timestamp() WHERE id=$1', [id(100)]);
  const second = await browserRuns(repo, owner, route('?scope=history&cursor=' + encodeURIComponent(first.nextCursor)));
  assert.deepEqual(second.runs.map(task => task.id), Array.from({ length:50 }, (_, index) => id(149 - index)));
  assert.equal(second.nextCursor, undefined);
  assert.equal(new Set([...first.runs,...second.runs].map(task => task.id)).size, 100);
  const literalReleased = await browserRuns(repo, owner,
    route('?scope=history&q=' + encodeURIComponent(' 100%_nEeDle ') + '&status=released'));
  assert.deepEqual(literalReleased.runs.map(task => task.id), [id(100)], 'literal wildcard characters, case-insensitive search, status and pre-pagination filtering');
  const literalFailed = await browserRuns(repo, owner,
    route('?scope=history&q=' + encodeURIComponent('100%_NEEDLE') + '&status=failed'));
  assert.deepEqual(literalFailed.runs.map(task => task.id), [id(102)]);
  const exactUuid = await browserRuns(repo, owner, route('?scope=history&q=' + encodeURIComponent(id(150))));
  assert.deepEqual(exactUuid.runs.map(task => task.id), [id(150)], 'a complete UUID matches the task ID only, not a title containing it');
  const statusAll = await browserRuns(repo, owner, route('?scope=history&status=all'));
  assert.deepEqual(statusAll.runs.map(task => task.id), first.runs.map(task => task.id));
  assert.deepEqual((await browserRuns(repo, other, route('?scope=history'))).runs.map(task => task.id), [id(201)]);
  assert.equal((await browserRuns(repo, admin, route('?scope=history&q=100%25_needle&status=released'))).runs[0]?.id, id(100));
  assert.throws(() => browserRuns(repo, owner, route('?scope=review')), { code:'permission_denied',status:403 });
  for (const bad of ['', 'not-a-cursor', 'v1.' + Buffer.from('2026-02-30T03:00:00.123456Z|' + id(100)).toString('base64url')]) {
    await assert.rejects(browserRuns(repo, owner, route('?scope=history&cursor=' + encodeURIComponent(bad))),
      { code:'invalid_args', status:400 });
  }

  await pool.query("UPDATE cloud_browser_runs SET status='released',slot=NULL WHERE task_id=$1", [id(2)]);
  assert.deepEqual((await browserRuns(repo, owner, route())).runs.map(task => task.id), [id(6),id(5),id(1)]);
  const refreshed = await browserRuns(repo, owner, route('?scope=history&cursor=' + encodeURIComponent(first.nextCursor)));
  assert.deepEqual(refreshed.runs.map(task => task.id), Array.from({ length:50 }, (_, index) => id(149 - index)));
  assert.ok(refreshed.nextCursor);
  const third = await browserRuns(repo, owner, route('?scope=history&cursor=' + encodeURIComponent(refreshed.nextCursor)));
  assert.deepEqual(third.runs.map(task => task.id), [id(2)]);
  assert.equal(third.nextCursor, undefined);
});
