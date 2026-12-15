import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSnapshot,
  weekFacts,
  lastCompleteWeek,
  untracedNumbers,
  slopeOf,
  epley,
} from '../src/lib/fitness-stats.js';

const session = (id, date, type, entries, extra = {}) => ({
  kind: 'session',
  id,
  data: JSON.stringify({ id, date, type, entries, clockIn: '09:45', clockOut: '10:37', timeZone: 'Asia/Calcutta', notes: 'private note', unit: 'kg', ...extra }),
});
const food = (date, items) => ({ kind: 'food', id: date, data: JSON.stringify({ items }) });
const item = (name, kcal, protein, price, qty = 1, done = true) => ({ name, kcal, protein, price, qty, done });

function fixture() {
  const rows = [
    { kind: 'settings', id: 'all', data: JSON.stringify({ kcalGoal: 2200, proteinGoal: 120, syncToken: 'super-secret' }) },
    { kind: 'gymdays', id: 'all', data: JSON.stringify(['2026-10-01', '2026-11-02']) },
    { kind: 'weight', id: '2026-11-02', data: '67.4' },
    { kind: 'weight', id: '2026-11-05', data: '67.0' },
    { kind: 'weight', id: '2026-11-09', data: '66.8' },
    { kind: 'weight', id: '2026-11-12', data: '66.4' },
    food('2026-11-10', [item('Eggs', 300, 20, 30, 2), item('Rice', 200, 4, 10, 1, false)]),
    food('2026-11-11', [item('Eggs', 300, 20, 30, 1)]),
    food('2026-11-12', [item('Skipped', 500, 10, 50, 1, false)]),
  ];
  // Eight bench sessions, 2 days apart, adding 2.5 kg each time.
  for (let i = 0; i < 8; i++) {
    const date = `2026-11-${String(2 + i * 2).padStart(2, '0')}`;
    rows.push(session(`s${i}`, date, 'push', [{ name: 'Bench Press', sets: [{ weight: 40 + i * 2.5, reps: 10 }, { weight: 40, reps: 8 }] }]));
  }
  return rows;
}

test('epley and slopeOf', () => {
  assert.equal(epley(60, 30), 120);
  assert.equal(slopeOf([[0, 1], [1, 3], [2, 5]]), 2);
  assert.equal(slopeOf([[1, 1], [1, 2]]), null);
});

test('the snapshot never carries private fields', () => {
  const text = JSON.stringify(buildSnapshot(fixture(), '2026-11-16'));
  for (const leak of ['clockIn', 'clockOut', '09:45', '10:37', 'timeZone', 'Calcutta', 'private note', 'super-secret', 'syncToken', '67.4', '66.4']) {
    assert.ok(!text.includes(leak), `snapshot leaked ${leak}`);
  }
});

test('weight is published as change from the first weigh-in', () => {
  const s = buildSnapshot(fixture(), '2026-11-16');
  assert.deepEqual(s.weight.points[0], ['2026-11-02', 0]);
  assert.deepEqual(s.weight.points.at(-1), ['2026-11-12', -1]);
  assert.ok(s.weight.kgPerWeek < 0);
});

test('a weight trend needs four weigh-ins across a week', () => {
  const rows = fixture().filter((r) => !(r.kind === 'weight' && r.id >= '2026-11-09'));
  assert.equal(buildSnapshot(rows, '2026-11-16').weight.kgPerWeek, null);
});

test('food days count only ticked items, and unticked days are unknown', () => {
  const s = buildSnapshot(fixture(), '2026-11-16');
  assert.deepEqual(s.foodDays.map((f) => f.date), ['2026-11-10', '2026-11-11']);
  assert.deepEqual(s.foodDays[0], { date: '2026-11-10', kcal: 600, protein: 40, cost: 60, gym: true });
  assert.equal(s.foodDays[1].gym, false);
});

test('sessions reduce to volume and sets; gym days merge both sources', () => {
  const s = buildSnapshot(fixture(), '2026-11-16');
  assert.deepEqual(s.sessions[0], { date: '2026-11-02', type: 'push', exercises: 1, sets: 2, volume: 720 });
  assert.equal(s.gymDates[0], '2026-10-01');
  assert.equal(s.gymDates.length, 9); // 8 sessions, one shared with the imported list
});

test('lifts track the estimated one-rep max per session', () => {
  const [bench] = buildSnapshot(fixture(), '2026-11-16').lifts;
  assert.equal(bench.name, 'Bench Press');
  assert.equal(bench.sessions, 8);
  assert.equal(bench.points[0][1], 53.3);
  assert.equal(bench.best, 76.7);
  assert.equal(bench.stalled, false);
  assert.ok(bench.changePct > 20);
});

test('nothing after asOf is included', () => {
  const s = buildSnapshot(fixture(), '2026-11-09');
  assert.equal(s.sessions.at(-1).date, '2026-11-08');
  assert.equal(s.foodDays.length, 0);
  assert.equal(s.lastLogged, '2026-11-09');
});

test('lastCompleteWeek: a Sunday closes its own week', () => {
  assert.deepEqual(lastCompleteWeek('2026-12-13'), { start: '2026-12-07', end: '2026-12-13' }); // Sun
  assert.deepEqual(lastCompleteWeek('2026-12-14'), { start: '2026-12-07', end: '2026-12-13' }); // Mon
  assert.deepEqual(lastCompleteWeek('2026-12-12'), { start: '2026-11-30', end: '2026-12-06' }); // Sat
});

test('weekFacts covers one Monday-to-Sunday week', () => {
  const f = weekFacts(buildSnapshot(fixture(), '2026-11-16'), '2026-11-09');
  assert.equal(f.training.workoutDays, 3); // 10th, 12th, 14th
  assert.equal(f.nutrition.loggedDays, 2);
  assert.equal(f.nutrition.avgKcal, 450);
  assert.equal(f.nutrition.avgKcalVsGoal, -1750);
  assert.deepEqual(f.training.personalBests, ['Bench Press']);
  assert.equal(f.hasData, true);
  assert.equal(weekFacts(buildSnapshot(fixture(), '2026-11-16'), '2026-09-07').hasData, false);
});

test('untracedNumbers finds figures that are not in the facts', () => {
  const facts = { avgKcal: 2166, change: -0.36, note: 'over goal on 8 of 18 days', week: { start: '2026-12-07' } };
  assert.deepEqual(untracedNumbers('You averaged 2,166 kcal, down 0.4 kg, over on 8 of 18.', facts), []);
  assert.deepEqual(untracedNumbers('You averaged 2200 kcal across 5 days.', facts), ['2200', '5']);
  assert.deepEqual(untracedNumbers('A quiet week.', facts), []);
});
