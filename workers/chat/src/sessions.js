/**
 * /sessions: full workout-session sync from the rep-log PWA to the private
 * workout-planner site. Where /gym stores dates only and serves them to
 * anyone, this route stores the whole session record (exercises, weights,
 * times, notes) and serves it only to a caller holding the same token.
 *
 * POST { token, sessions: [record...], deleted: [id...] } upserts records and
 * writes tombstones. GET with `Authorization: Bearer <token>` and an optional
 * `?since=<ISO>` returns everything synced after that instant. The token is
 * GYM_SYNC_TOKEN, the one rep-log already holds, so turning the setting on
 * in the app enables both routes at once.
 *
 * Storage: one KV entry per session under `wk:session:<id>` in the RATE
 * namespace, with `{ syncedAt, date, deleted }` as metadata so a GET can
 * decide what to fetch from the key listing alone.
 */

export const KEY_PREFIX = 'wk:session:';
export const MAX_SESSIONS_PER_POST = 25;
export const MAX_RECORD_BYTES = 32 * 1024;
export const MAX_NAME_CHARS = 80;
export const MAX_NOTES_CHARS = 2000;
export const MAX_STRING_CHARS = 200; // warm-up activity, time zone, anything else free-form

const SESSION_ORIGINS = ['https://rep-logs.netlify.app', 'http://localhost:8788'];
const ID_RE = /^[\w-]{1,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const TYPES = new Set(['push', 'pull', 'legs']);

function sessionCors(request, env) {
  const origin = request.headers.get('Origin') ?? '';
  const allowed = [env.ALLOWED_ORIGIN, ...SESSION_ORIGINS].includes(origin) ? origin : env.ALLOWED_ORIGIN;
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}

const isPosInt = (n) => Number.isInteger(n) && n > 0;
const isPosNum = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;
const optString = (s, max) => s === null || (typeof s === 'string' && s.length <= max);
const optPosInt = (n) => n === null || isPosInt(n);

/**
 * Validate one rep-log record. Returns a string naming the first problem, or
 * null when the record is acceptable. The shape is exactly what rep-log's
 * buildRecord() produces; anything extra or missing is rejected so a bad
 * client build cannot fill KV with junk.
 */
export function validateRecord(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return 'record must be an object';
  if (typeof r.id !== 'string' || !ID_RE.test(r.id)) return 'id must be 1-64 word characters';
  if (typeof r.date !== 'string' || !DATE_RE.test(r.date) || isNaN(Date.parse(r.date))) return `${r.id}: date must be YYYY-MM-DD`;
  if (!TYPES.has(r.type)) return `${r.id}: type must be push, pull or legs`;
  if (!Array.isArray(r.entries) || !r.entries.length) return `${r.id}: entries must be a non-empty array`;
  for (const e of r.entries) {
    if (!e || typeof e !== 'object') return `${r.id}: entry must be an object`;
    if (typeof e.name !== 'string' || !e.name.trim() || e.name.length > MAX_NAME_CHARS) return `${r.id}: exercise name must be 1-${MAX_NAME_CHARS} characters`;
    if (!Array.isArray(e.sets) || !e.sets.length) return `${r.id}: ${e.name} needs at least one set`;
    for (const s of e.sets) {
      if (!s || typeof s !== 'object') return `${r.id}: set must be an object`;
      if (!isPosInt(s.reps)) return `${r.id}: ${e.name} reps must be a positive integer`;
      if (!(s.weight === null || isPosNum(s.weight))) return `${r.id}: ${e.name} weight must be null or a positive number`;
    }
  }
  if (!r.warmup || typeof r.warmup !== 'object') return `${r.id}: warmup must be an object`;
  if (!optString(r.warmup.activity, MAX_STRING_CHARS)) return `${r.id}: warmup.activity must be null or a short string`;
  if (!optPosInt(r.warmup.minutes)) return `${r.id}: warmup.minutes must be null or a positive integer`;
  if (!r.stretch || typeof r.stretch !== 'object') return `${r.id}: stretch must be an object`;
  if (!optPosInt(r.stretch.minutes)) return `${r.id}: stretch.minutes must be null or a positive integer`;
  if (!optString(r.notes, MAX_NOTES_CHARS)) return `${r.id}: notes must be null or at most ${MAX_NOTES_CHARS} characters`;
  if (!(r.clockIn === null || (typeof r.clockIn === 'string' && CLOCK_RE.test(r.clockIn)))) return `${r.id}: clockIn must be null or HH:MM`;
  if (!(r.clockOut === null || (typeof r.clockOut === 'string' && CLOCK_RE.test(r.clockOut)))) return `${r.id}: clockOut must be null or HH:MM`;
  if (typeof r.timeZone !== 'string' || !r.timeZone || r.timeZone.length > MAX_STRING_CHARS) return `${r.id}: timeZone must be a string`;
  if (r.unit !== 'kg' && r.unit !== 'lb') return `${r.id}: unit must be kg or lb`;
  if (JSON.stringify(r).length > MAX_RECORD_BYTES) return `${r.id}: record exceeds ${MAX_RECORD_BYTES} bytes`;
  return null;
}

/** Validate a whole POST body. Returns { sessions, deleted } or { error }. */
export function validateBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'body must be an object' };
  const sessions = body.sessions ?? [];
  const deleted = body.deleted ?? [];
  if (!Array.isArray(sessions)) return { error: 'sessions must be an array' };
  if (!Array.isArray(deleted)) return { error: 'deleted must be an array' };
  if (sessions.length > MAX_SESSIONS_PER_POST) return { error: `at most ${MAX_SESSIONS_PER_POST} sessions per request` };
  if (deleted.length > MAX_SESSIONS_PER_POST) return { error: `at most ${MAX_SESSIONS_PER_POST} deletions per request` };
  for (const r of sessions) {
    const problem = validateRecord(r);
    if (problem) return { error: problem };
  }
  for (const id of deleted) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return { error: 'deleted ids must be 1-64 word characters' };
  }
  if (!sessions.length && !deleted.length) return { error: 'nothing to sync' };
  return { sessions, deleted };
}

function bearer(request) {
  const auth = request.headers.get('Authorization') ?? '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

/** Every key under the prefix, with metadata, across however many list pages KV needs. */
async function listAll(kv) {
  const keys = [];
  let cursor;
  for (;;) {
    const page = await kv.list({ prefix: KEY_PREFIX, cursor });
    keys.push(...page.keys);
    if (page.list_complete || !page.cursor) break;
    cursor = page.cursor;
  }
  return keys;
}

export async function handleSessions(request, env) {
  const cors = sessionCors(request, env);
  const headers = { 'Content-Type': 'application/json', ...cors };
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers });
  if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

  const kv = env.RATE;
  const now = new Date().toISOString();

  if (request.method === 'GET') {
    const token = bearer(request);
    if (!env.GYM_SYNC_TOKEN || token !== env.GYM_SYNC_TOKEN) return reply(401, { error: 'Unauthorized' });
    const url = new URL(request.url);
    const sinceRaw = url.searchParams.get('since');
    let since = null;
    if (sinceRaw) {
      if (isNaN(Date.parse(sinceRaw))) return reply(400, { error: 'since must be an ISO timestamp' });
      since = new Date(sinceRaw).toISOString();
    }
    const keys = await listAll(kv);
    const sessions = [];
    const deleted = [];
    for (const k of keys) {
      const meta = k.metadata ?? {};
      // Entries written before metadata existed have none; fetch them to be safe.
      if (since && meta.syncedAt && meta.syncedAt <= since) continue;
      const record = await kv.get(k.name, 'json');
      if (!record) continue;
      if (since && record.syncedAt && record.syncedAt <= since) continue;
      if (record.deleted) deleted.push({ id: record.id, syncedAt: record.syncedAt });
      else sessions.push(record);
    }
    sessions.sort((a, b) => (a.date === b.date ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.date < b.date ? -1 : 1));
    deleted.sort((a, b) => (a.id < b.id ? -1 : 1));
    return reply(200, { serverTime: now, sessions, deleted });
  }

  if (request.method !== 'POST') return reply(405, { error: 'GET or POST' });

  let body;
  try {
    body = await request.json();
  } catch {
    return reply(400, { error: 'Invalid JSON' });
  }
  const token = body?.token;
  if (!env.GYM_SYNC_TOKEN || token !== env.GYM_SYNC_TOKEN) return reply(401, { error: 'Unauthorized' });

  const parsed = validateBody(body);
  if (parsed.error) return reply(400, { error: parsed.error });

  for (const r of parsed.sessions) {
    await kv.put(KEY_PREFIX + r.id, JSON.stringify({ ...r, syncedAt: now }), {
      metadata: { syncedAt: now, date: r.date, deleted: false },
    });
  }
  for (const id of parsed.deleted) {
    await kv.put(KEY_PREFIX + id, JSON.stringify({ id, deleted: true, syncedAt: now }), {
      metadata: { syncedAt: now, deleted: true },
    });
  }
  return reply(200, { ok: true, stored: parsed.sessions.length, deleted: parsed.deleted.length });
}
