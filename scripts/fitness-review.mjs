/**
 * fitness-review.mjs: writes the weekly training review on /fitness.
 *
 * The split of labour is the point. src/lib/fitness-stats.js computes every
 * number for the week from the public snapshot. The model is handed those
 * facts and writes the prose around them: it does no arithmetic and sees no
 * raw rows. Its draft is then checked in code, and a draft containing any
 * figure that cannot be traced back to the facts is rejected. After three
 * rejected drafts the week simply gets no review, which is better than a
 * confident wrong one.
 *
 * Reviews are appended to data/fitness-reviews.json and never rewritten, so
 * the file reads as a history.
 *
 *   node scripts/fitness-review.mjs --check    exit 0 and print "needed" or "skip: <why>"
 *   node scripts/fitness-review.mjs            write the review if one is needed
 *   node scripts/fitness-review.mjs --week 2026-12-07   a specific Monday
 *
 * Uses the Claude Code CLI in print mode, authenticated in CI by
 * CLAUDE_CODE_OAUTH_TOKEN (the same secret the weekly learnings note uses).
 */
import { readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { lastCompleteWeek, weekFacts, untracedNumbers } from '../src/lib/fitness-stats.js';

const DATA = path.resolve(import.meta.dirname, '../data');
const SNAPSHOT = path.join(DATA, 'fitness.json');
const REVIEWS = path.join(DATA, 'fitness-reviews.json');
const ATTEMPTS = 3;

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);

const snap = JSON.parse(await readFile(SNAPSHOT, 'utf8'));
const store = JSON.parse(await readFile(REVIEWS, 'utf8').catch(() => '{"reviews":[]}'));
const weekStart = flag('--week') || lastCompleteWeek(snap.asOf).start;
const facts = weekFacts(snap, weekStart);

const skip = store.reviews.some((r) => r.week.start === weekStart)
  ? 'already reviewed'
  : !facts.hasData
    ? 'nothing was logged that week'
    : null;

if (args.includes('--check') || skip) {
  console.log(skip ? `skip: ${skip} (week of ${weekStart})` : `needed (week of ${weekStart})`);
  process.exit(0);
}

const { hasData: _h, ...payload } = facts;

const prompt = `You are writing this week's entry in a public training journal on a personal website. The journal belongs to one person who lifts on a push / pull / legs split and logs food, cost and body weight alongside it. Each week a short review is added under the charts. Readers are visitors to the site, some of them technical, who want an honest read of how the week went. Address the review to the owner as "you".

Below are the week's facts as JSON. Every number in them was computed by code from the logs, so they are exact. Your job is the part code is bad at: deciding which two or three things matter this week, connecting training, food and weight where the facts support a connection, and saying it plainly.

Rules, and the reason for each:
- Use only numbers that appear in the facts, written as they appear (rounding to a whole number is fine). Do no arithmetic of your own: no sums, differences, percentages or averages that are not already in the facts. The review is checked by a script and rejected if it contains any figure that is not in the facts, because a public page with a wrong number on it is worse than no review.
- If a figure you would like is missing, write around it in words rather than deriving it.
- Fields that are null mean nothing was logged for them. Say so briefly if it matters, and do not guess.
- Strength figures are estimated one-rep maxes from the best set, not lifts actually performed at that weight. "stalled" means the best of the last three sessions is no better than the best before them.
- Weight is recorded only as a change, never as an absolute figure, so do not state or imply a body weight.
- A single week of one person's data cannot prove cause. Describe what happened alongside what, and leave causal claims and medical or dietary prescriptions out.
- Be specific to this week. Leave out general fitness advice that would be true of any week, and leave out praise that is not tied to a fact.
- If the week was thin (few sessions, little food logged), write less. A two-sentence review of a quiet week is correct.
- Plain punctuation only: no em dashes or en dashes, use commas, colons or full stops instead.

Reply with one JSON object and nothing else, in this shape:
{"headline": "at most 8 words, no trailing full stop", "paragraphs": ["one or two short paragraphs, each at most 70 words"], "watch": "one sentence on the single thing worth watching next week, grounded in the facts"}

Facts for the week of ${payload.week.start} to ${payload.week.end}:
${JSON.stringify(payload, null, 1)}`;

function ask(text) {
  const res = spawnSync('claude', ['-p', '--output-format', 'text'], {
    input: text,
    encoding: 'utf8',
    // A neutral directory, so no project instructions or skills are loaded.
    cwd: os.tmpdir(),
    shell: process.platform === 'win32',
    timeout: 5 * 60 * 1000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`claude exited ${res.status}: ${String(res.stderr).slice(0, 400)}`);
  return res.stdout;
}

/** Returns the parsed review, or a string describing why the draft fails. */
function vet(out) {
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) return 'The reply was not a JSON object.';
  let r;
  try {
    r = JSON.parse(m[0]);
  } catch {
    return 'The reply was not valid JSON.';
  }
  const paragraphs = Array.isArray(r.paragraphs) ? r.paragraphs.filter((p) => typeof p === 'string' && p.trim()) : [];
  if (typeof r.headline !== 'string' || typeof r.watch !== 'string' || paragraphs.length < 1 || paragraphs.length > 2) {
    return 'The JSON must have a headline string, one or two paragraphs and a watch string.';
  }
  const all = [r.headline, ...paragraphs, r.watch].join('\n');
  if (/[\u2013\u2014]/.test(all)) return 'It contains an em dash or en dash. Use commas, colons or full stops.';
  if (paragraphs.some((p) => p.split(/\s+/).length > 85)) return 'A paragraph is over the length limit.';
  const stray = untracedNumbers(all, payload);
  if (stray.length) {
    return `These figures are not in the facts: ${stray.join(', ')}. Remove them or replace them with figures that are, without deriving new ones.`;
  }
  return {
    headline: r.headline.trim().replace(/\.$/, ''),
    paragraphs: paragraphs.map((p) => p.trim()),
    watch: r.watch.trim(),
  };
}

let review = null;
let feedback = '';
for (let i = 1; i <= ATTEMPTS && !review; i++) {
  const out = ask(prompt + feedback);
  const result = vet(out);
  if (typeof result === 'string') {
    console.log(`Draft ${i} rejected: ${result}`);
    feedback = `\n\nYour previous draft was rejected by the checking script. ${result} Write it again.\nPrevious draft:\n${out.trim().slice(0, 2000)}`;
  } else {
    review = result;
  }
}

if (!review) {
  // Silence is a valid output. The sync that called this should still succeed.
  console.log(`No review written for the week of ${weekStart}: every draft failed the checks.`);
  process.exit(0);
}

store.reviews.push({
  week: payload.week,
  written: new Date().toISOString().slice(0, 10),
  ...review,
  // How much the review was grounded in, shown as provenance on the page.
  basis: {
    sessions: payload.training.sessions.length,
    lifts: payload.training.lifts.length,
    foodDays: payload.nutrition.loggedDays,
    weighIns: payload.weight.weighIns,
  },
});
store.reviews.sort((a, b) => (a.week.start < b.week.start ? -1 : 1));
await writeFile(REVIEWS, JSON.stringify(store, null, 2) + '\n');
console.log(`Review written for the week of ${weekStart}: ${review.headline}`);
