/**
 * fitness-sync.mjs: regenerates data/fitness.json from the rep-log D1 database.
 *
 * Reads every live record in one query, reduces it to public aggregates with
 * src/lib/fitness-stats.js and writes only those. Raw rows are never written
 * to disk, so session times, notes and absolute body weight stay in D1.
 *
 * Run in CI:    .github/workflows/fitness-sync.yml (daily + manual)
 *               needs CLOUDFLARE_ACCOUNT_ID and a CLOUDFLARE_API_TOKEN that
 *               can read D1.
 * Run locally:  export the rows with wrangler, outside the repo, then
 *                 npx wrangler d1 execute rep-log --remote --json \
 *                   --command "SELECT kind,id,data FROM records WHERE deleted=0" > ../records.json
 *                 node scripts/fitness-sync.mjs --from ../records.json
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildSnapshot } from '../src/lib/fitness-stats.js';

// Not a secret: the id is in rep-log's public wrangler.toml and is useless
// without an API token for the account.
const DATABASE_ID = '9106b57c-6c46-4c86-84e3-1277a689c017';
const SQL = 'SELECT kind, id, data FROM records WHERE deleted = 0';
const OUT = path.resolve(import.meta.dirname, '../data/fitness.json');
// The log is kept in India, so days are IST calendar days. The snapshot stops
// at yesterday: today is still being logged, and a half-eaten day would drag
// every average down.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

async function fromD1() {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!account || !token) {
    throw new Error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN, or pass --from <rows.json>.');
  }
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${DATABASE_ID}/query`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: SQL }),
    }
  );
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.success) {
    const why = body?.errors?.map((e) => e.message).join('; ') || res.statusText;
    throw new Error(`D1 query failed (${res.status}): ${why}`);
  }
  return body.result[0].results;
}

async function fromFile(file) {
  const parsed = JSON.parse(await readFile(file, 'utf8'));
  // Accepts wrangler's --json output or a bare array of rows.
  return Array.isArray(parsed) && parsed[0]?.results ? parsed[0].results : parsed;
}

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);

const rows = flag('--from') ? await fromFile(flag('--from')) : await fromD1();
const asOf = flag('--as-of') || new Date(Date.now() + IST_OFFSET_MS - DAY_MS).toISOString().slice(0, 10);
const snapshot = buildSnapshot(rows, asOf);

if (snapshot.gymDates.length === 0 && snapshot.foodDays.length === 0) {
  // An empty read is far more likely a broken query than a deleted history.
  throw new Error('No sessions or food days came back. Refusing to overwrite the snapshot with nothing.');
}

await writeFile(OUT, JSON.stringify(snapshot) + '\n');
console.log(
  `fitness.json: as of ${asOf}, ${snapshot.gymDates.length} workout days, ${snapshot.sessions.length} sessions, ` +
    `${snapshot.foodDays.length} food days, ${snapshot.weight.points.length} weigh-ins, ${snapshot.highlights.length} highlights.`
);
