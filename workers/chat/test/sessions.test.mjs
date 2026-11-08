/**
 * Tests for the /sessions route, run against a fake KV namespace that
 * mimics list pagination and metadata. No network, no wrangler.
 *
 *   npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  handleSessions,
  validateRecord,
  validateBody,
  KEY_PREFIX,
  MAX_SESSIONS_PER_POST,
  MAX_RECORD_BYTES,
} from '../src/sessions.js';

const TOKEN = 'test-token';
const ORIGIN = 'https://rep-logs.netlify.app';

/** In-memory KV with the subset of the API the route uses, paged like the real one. */
function fakeKV(pageSize = 1000) {
  const store = new Map();
  return {
    store,
    async get(key, type) {
      const v = store.get(key);
      if (v === undefined) return null;
      return type === 'json' ? JSON.parse(v.value) : v.value;
    },
    async put(key, value, opts = {}) {
      store.set(key, { value, metadata: opts.metadata ?? null });
    },
    async list({ prefix = '', cursor } = {}) {
      const all = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const slice = all.slice(start, start + pageSize);
      const next = start + pageSize;
      return {
        keys: slice.map((name) => ({ name, metadata: store.get(name).metadata })),
        list_complete: next >= all.length,
        cursor: next < all.length ? String(next) : undefined,
      };
    },
  };
}

function env(kv, token = TOKEN) {
  const e = { RATE: kv, ALLOWED_ORIGIN: 'https://lokeshnanda.com' };
  if (token !== null) e.GYM_SYNC_TOKEN = token;
  return e;
}

function record(overrides = {}) {
  return {
    id: 'abc-1',
    date: '2026-11-06',
    type: 'push',
    entries: [
      { name: 'Bench Press', sets: [{ weight: 40, reps: 12 }, { weight: 45, reps: 10 }] },
      { name: 'Dips', sets: [{ weight: null, reps: 15 }] },
    ],
    warmup: { activity: 'Treadmill', minutes: 10 },
    stretch: { minutes: 10 },
    notes: 'Right shoulder slightly tight',
    clockIn: '06:32',
    clockOut: '07:48',
    timeZone: 'Asia/Kolkata',
    unit: 'kg',
    ...overrides,
  };
}

function post(body, { token = TOKEN, raw } = {}) {
  return new Request('https://api.lokeshnanda.com/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
    body: raw ?? JSON.stringify({ token, ...body }),
  });
}

function get({ token = TOKEN, since, noAuth } = {}) {
  const url = new URL('https://api.lokeshnanda.com/sessions');
  if (since) url.searchParams.set('since', since);
  const headers = { Origin: ORIGIN };
  if (!noAuth) headers.Authorization = `Bearer ${token}`;
  return new Request(url, { method: 'GET', headers });
}

// ---------- validators ----------

test('validateRecord accepts the rep-log buildRecord shape', () => {
  assert.equal(validateRecord(record()), null);
  assert.equal(validateRecord(record({ notes: null, clockIn: null, clockOut: null, warmup: { activity: null, minutes: null }, stretch: { minutes: null } })), null);
  assert.equal(validateRecord(record({ unit: 'lb' })), null);
});

test('validateRecord names the first problem', () => {
  assert.match(validateRecord(null), /object/);
  assert.match(validateRecord(record({ id: 'has space' })), /id/);
  assert.match(validateRecord(record({ id: 'x'.repeat(65) })), /id/);
  assert.match(validateRecord(record({ date: '2026-13-40' })), /date/);
  assert.match(validateRecord(record({ date: '6 Nov 2026' })), /date/);
  assert.match(validateRecord(record({ type: 'arms' })), /type/);
  assert.match(validateRecord(record({ entries: [] })), /entries/);
  assert.match(validateRecord(record({ entries: [{ name: 'x'.repeat(81), sets: [{ weight: 1, reps: 1 }] }] })), /name/);
  assert.match(validateRecord(record({ entries: [{ name: 'Bench', sets: [] }] })), /set/);
  assert.match(validateRecord(record({ entries: [{ name: 'Bench', sets: [{ weight: 40, reps: 0 }] }] })), /reps/);
  assert.match(validateRecord(record({ entries: [{ name: 'Bench', sets: [{ weight: 40, reps: 2.5 }] }] })), /reps/);
  assert.match(validateRecord(record({ entries: [{ name: 'Bench', sets: [{ weight: -5, reps: 5 }] }] })), /weight/);
  assert.match(validateRecord(record({ entries: [{ name: 'Bench', sets: [{ weight: '40', reps: 5 }] }] })), /weight/);
  assert.match(validateRecord(record({ warmup: { activity: 'Run', minutes: -1 } })), /warmup/);
  assert.match(validateRecord(record({ stretch: { minutes: 'ten' } })), /stretch/);
  assert.match(validateRecord(record({ notes: 'n'.repeat(2001) })), /notes/);
  assert.match(validateRecord(record({ clockIn: '25:00' })), /clockIn/);
  assert.match(validateRecord(record({ clockOut: '7:48' })), /clockOut/);
  assert.match(validateRecord(record({ timeZone: '' })), /timeZone/);
  assert.match(validateRecord(record({ unit: 'st' })), /unit/);
});

test('validateRecord rejects a record over the byte cap', () => {
  const big = record({ notes: 'n'.repeat(1999), entries: Array.from({ length: 400 }, (_, i) => ({ name: `Exercise ${i}`.padEnd(80, 'x'), sets: [{ weight: 1, reps: 1 }] })) });
  assert.ok(JSON.stringify(big).length > MAX_RECORD_BYTES);
  assert.match(validateRecord(big), /bytes/);
});

test('validateBody enforces shape and caps', () => {
  assert.match(validateBody(null).error, /object/);
  assert.match(validateBody({ sessions: 'x' }).error, /sessions/);
  assert.match(validateBody({ deleted: 'x' }).error, /deleted/);
  assert.match(validateBody({}).error, /nothing/);
  assert.match(validateBody({ sessions: Array.from({ length: MAX_SESSIONS_PER_POST + 1 }, () => record()) }).error, /at most/);
  assert.match(validateBody({ deleted: ['bad id'] }).error, /deleted ids/);
  const ok = validateBody({ sessions: [record()], deleted: ['abc-2'] });
  assert.equal(ok.sessions.length, 1);
  assert.deepEqual(ok.deleted, ['abc-2']);
});

// ---------- POST ----------

test('POST stores records with syncedAt and metadata', async () => {
  const kv = fakeKV();
  const res = await handleSessions(post({ sessions: [record(), record({ id: 'abc-2', date: '2026-11-07', type: 'pull' })] }), env(kv));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, stored: 2, deleted: 0 });
  const stored = kv.store.get(KEY_PREFIX + 'abc-1');
  const value = JSON.parse(stored.value);
  assert.equal(value.id, 'abc-1');
  assert.equal(value.entries[0].name, 'Bench Press');
  assert.ok(!isNaN(Date.parse(value.syncedAt)));
  assert.deepEqual(stored.metadata, { syncedAt: value.syncedAt, date: '2026-11-06', deleted: false });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});

test('POST upserts by id and a tombstone overwrites a record', async () => {
  const kv = fakeKV();
  const e = env(kv);
  await handleSessions(post({ sessions: [record()] }), e);
  await handleSessions(post({ sessions: [record({ notes: 'edited' })] }), e);
  assert.equal(JSON.parse(kv.store.get(KEY_PREFIX + 'abc-1').value).notes, 'edited');
  assert.equal(kv.store.size, 1);

  const res = await handleSessions(post({ deleted: ['abc-1', 'never-existed'] }), e);
  assert.deepEqual(await res.json(), { ok: true, stored: 0, deleted: 2 });
  const tomb = kv.store.get(KEY_PREFIX + 'abc-1');
  const value = JSON.parse(tomb.value);
  assert.deepEqual(Object.keys(value).sort(), ['deleted', 'id', 'syncedAt']);
  assert.equal(value.deleted, true);
  assert.deepEqual(tomb.metadata, { syncedAt: value.syncedAt, deleted: true });
  assert.ok(kv.store.has(KEY_PREFIX + 'never-existed'));
});

test('POST rejects invalid payloads without writing', async () => {
  const kv = fakeKV();
  const e = env(kv);
  let res = await handleSessions(post({}, { raw: '{not json' }), e);
  assert.equal(res.status, 400);
  res = await handleSessions(post({ sessions: [record(), record({ id: 'bad', type: 'arms' })] }), e);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /type/);
  res = await handleSessions(post({ sessions: Array.from({ length: 26 }, (_, i) => record({ id: `s${i}` })) }), e);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /at most 25/);
  res = await handleSessions(post({ sessions: [] }), e);
  assert.equal(res.status, 400);
  assert.equal(kv.store.size, 0);
});

test('POST and GET require the token', async () => {
  const kv = fakeKV();
  let res = await handleSessions(post({ sessions: [record()] }, { token: 'wrong' }), env(kv));
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: 'Unauthorized' });
  res = await handleSessions(post({ sessions: [record()] }), env(kv, null)); // secret not configured
  assert.equal(res.status, 401);
  res = await handleSessions(get({ token: 'wrong' }), env(kv));
  assert.equal(res.status, 401);
  res = await handleSessions(get({ noAuth: true }), env(kv));
  assert.equal(res.status, 401);
  assert.equal(kv.store.size, 0);
});

test('OPTIONS and unknown methods', async () => {
  const kv = fakeKV();
  const opt = await handleSessions(new Request('https://api.lokeshnanda.com/sessions', { method: 'OPTIONS', headers: { Origin: ORIGIN } }), env(kv));
  assert.equal(opt.status, 200);
  assert.equal(opt.headers.get('Access-Control-Allow-Headers'), 'Content-Type, Authorization');
  const del = await handleSessions(new Request('https://api.lokeshnanda.com/sessions', { method: 'DELETE' }), env(kv));
  assert.equal(del.status, 405);
  // An unknown origin falls back to the site origin, never echoes the caller.
  const other = await handleSessions(new Request('https://api.lokeshnanda.com/sessions', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }), env(kv));
  assert.equal(other.headers.get('Access-Control-Allow-Origin'), 'https://lokeshnanda.com');
});

// ---------- GET ----------

test('GET returns sessions sorted by date then id, plus tombstones', async () => {
  const kv = fakeKV();
  const e = env(kv);
  await handleSessions(post({
    sessions: [
      record({ id: 'b', date: '2026-11-07' }),
      record({ id: 'z', date: '2026-11-05' }),
      record({ id: 'a', date: '2026-11-07' }),
    ],
    deleted: ['gone'],
  }), e);
  const res = await handleSessions(get(), e);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(!isNaN(Date.parse(body.serverTime)));
  assert.deepEqual(body.sessions.map((s) => s.id), ['z', 'a', 'b']);
  assert.ok(body.sessions.every((s) => s.syncedAt && s.entries));
  assert.equal(body.deleted.length, 1);
  assert.equal(body.deleted[0].id, 'gone');
  assert.ok(body.deleted[0].syncedAt);
});

test('GET ?since filters on syncedAt via metadata and rejects bad timestamps', async () => {
  const kv = fakeKV();
  const e = env(kv);
  await handleSessions(post({ sessions: [record({ id: 'old' })] }), e);
  // Backdate the first write so the second is strictly newer.
  const old = kv.store.get(KEY_PREFIX + 'old');
  const past = '2026-01-01T00:00:00.000Z';
  old.value = JSON.stringify({ ...JSON.parse(old.value), syncedAt: past });
  old.metadata = { ...old.metadata, syncedAt: past };
  await handleSessions(post({ sessions: [record({ id: 'new', date: '2026-11-08' })], deleted: ['dead'] }), e);

  let res = await handleSessions(get({ since: '2026-06-01T00:00:00Z' }), e);
  let body = await res.json();
  assert.deepEqual(body.sessions.map((s) => s.id), ['new']);
  assert.deepEqual(body.deleted.map((d) => d.id), ['dead']);

  res = await handleSessions(get({ since: past }), e); // boundary: equal is excluded
  body = await res.json();
  assert.deepEqual(body.sessions.map((s) => s.id), ['new']);

  res = await handleSessions(get({ since: '2000-01-01T00:00:00Z' }), e);
  body = await res.json();
  assert.deepEqual(body.sessions.map((s) => s.id), ['old', 'new']);

  res = await handleSessions(get({ since: 'yesterday' }), e);
  assert.equal(res.status, 400);
});

test('GET pages through the key listing with a cursor', async () => {
  const kv = fakeKV(4); // force several list pages
  const e = env(kv);
  const ids = Array.from({ length: 11 }, (_, i) => `s${String(i).padStart(2, '0')}`);
  await handleSessions(post({ sessions: ids.map((id, i) => record({ id, date: `2026-10-${String(i + 1).padStart(2, '0')}` })) }), e);
  const res = await handleSessions(get(), e);
  const body = await res.json();
  assert.deepEqual(body.sessions.map((s) => s.id), ids);
});

test('GET ignores keys outside the prefix and entries without metadata', async () => {
  const kv = fakeKV();
  const e = env(kv);
  await kv.put('gym:dates', JSON.stringify(['2026-11-06']));
  await kv.put(KEY_PREFIX + 'legacy', JSON.stringify({ ...record({ id: 'legacy' }), syncedAt: '2026-01-01T00:00:00.000Z' }));
  const res = await handleSessions(get({ since: '2026-06-01T00:00:00Z' }), e);
  const body = await res.json();
  assert.deepEqual(body.sessions, []); // fetched, then excluded by its own syncedAt
  const all = await (await handleSessions(get(), e)).json();
  assert.deepEqual(all.sessions.map((s) => s.id), ['legacy']);
});
