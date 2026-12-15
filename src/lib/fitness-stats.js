/**
 * Pure stats for the /fitness page. Turns the raw rep-log records (one row
 * per session, food day and weigh-in, as synced to D1) into the aggregate
 * snapshot committed at data/fitness.json.
 *
 * This file is the privacy boundary. The snapshot is public, so only what is
 * built here leaves the database. Deliberately never copied through: session
 * clock-in and clock-out times, time zone, free-text notes, absolute body
 * weight (only the change from the first weigh-in is published) and anything
 * from the settings record other than the two nutrition goals.
 *
 * No DOM, no I/O, no locale: every date is a 'YYYY-MM-DD' string in UTC, so
 * the node tests and the build produce the same numbers.
 */
const DAY = 86400000;
const KCAL_PER_KG = 7700;
const SPLITS = ['push', 'pull', 'legs'];
const DOW = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const parse = (s) => new Date(`${s}T00:00:00Z`);
const iso = (d) => d.toISOString().slice(0, 10);
export const addDays = (s, n) => iso(new Date(parse(s).valueOf() + n * DAY));
const daysBetween = (a, b) => Math.round((parse(b) - parse(a)) / DAY);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const round = (n, dp = 0) => {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
};
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Monday on or before the given day. */
export function mondayOf(s) {
  const d = parse(s);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return iso(d);
}

/** Least-squares slope of [x, y] points, or null when x never varies. */
export function slopeOf(pts) {
  const mx = mean(pts.map((p) => p[0]));
  const my = mean(pts.map((p) => p[1]));
  let n = 0;
  let d = 0;
  for (const [x, y] of pts) {
    n += (x - mx) * (y - my);
    d += (x - mx) * (x - mx);
  }
  return d ? n / d : null;
}

/** Epley one-rep-max estimate for a single set. */
export const epley = (weight, reps) => weight * (1 + reps / 30);

function decode(rows) {
  const out = { sessions: [], food: {}, weights: {}, gymdays: [], settings: {} };
  for (const r of rows) {
    let d = r.data;
    if (typeof d === 'string') {
      try {
        d = JSON.parse(d);
      } catch {
        continue;
      }
    }
    if (d == null) continue;
    if (r.kind === 'session' && ISO_DATE.test(d.date) && Array.isArray(d.entries)) out.sessions.push(d);
    else if (r.kind === 'food' && ISO_DATE.test(r.id) && Array.isArray(d.items)) out.food[r.id] = d.items;
    else if (r.kind === 'weight' && ISO_DATE.test(r.id) && Number.isFinite(Number(d))) out.weights[r.id] = Number(d);
    else if (r.kind === 'gymdays' && Array.isArray(d)) out.gymdays = d.filter((x) => ISO_DATE.test(x));
    else if (r.kind === 'settings' && typeof d === 'object') out.settings = d;
  }
  return out;
}

/** One session reduced to public numbers. Times and notes stop here. */
function summariseSession(s) {
  let sets = 0;
  let volume = 0;
  const lifts = [];
  for (const e of s.entries) {
    if (!e || typeof e.name !== 'string' || !Array.isArray(e.sets)) continue;
    let best = 0;
    let bestReps = 0;
    for (const t of e.sets) {
      const w = num(t.weight);
      const reps = num(t.reps);
      if (reps <= 0) continue;
      sets++;
      volume += w * reps;
      if (w > 0) best = Math.max(best, epley(w, reps));
      bestReps = Math.max(bestReps, reps);
    }
    if (bestReps > 0) lifts.push({ name: e.name.trim(), score: best > 0 ? round(best, 1) : bestReps, loaded: best > 0 });
  }
  const type = SPLITS.includes(s.type) ? s.type : 'other';
  return { date: s.date, type, exercises: lifts.length, sets, volume: Math.round(volume), lifts };
}

function foodDay(date, items, gymSet) {
  let kcal = 0;
  let protein = 0;
  let cost = 0;
  let done = 0;
  for (const it of items) {
    if (!it || !it.done) continue;
    const q = num(it.qty);
    kcal += num(it.kcal) * q;
    protein += num(it.protein) * q;
    cost += num(it.price) * q;
    done++;
  }
  // A day that was opened but never ticked is unknown, not zero.
  if (!done) return null;
  return { date, kcal: Math.round(kcal), protein: round(protein, 1), cost: Math.round(cost), gym: gymSet.has(date) };
}

function liftSeries(sessions) {
  const by = new Map();
  for (const s of sessions) {
    for (const l of s.lifts) {
      if (!by.has(l.name)) by.set(l.name, { name: l.name, loaded: l.loaded, types: {}, points: [] });
      const x = by.get(l.name);
      // Loaded and bodyweight scores are different units, never mixed.
      if (x.loaded !== l.loaded) continue;
      x.types[s.type] = (x.types[s.type] || 0) + 1;
      const last = x.points[x.points.length - 1];
      if (last && last[0] === s.date) last[1] = Math.max(last[1], l.score);
      else x.points.push([s.date, l.score]);
    }
  }
  return [...by.values()]
    .filter((x) => x.points.length >= 6)
    .map((x) => {
      const scores = x.points.map((p) => p[1]);
      // Compare the average of the first three sessions with the last three,
      // so one unusually good or bad day at either end does not set the story.
      const start = mean(scores.slice(0, 3));
      const now = mean(scores.slice(-3));
      const prior = Math.max(...scores.slice(0, -3));
      return {
        name: x.name,
        split: Object.entries(x.types).sort((a, b) => b[1] - a[1])[0][0],
        unit: x.loaded ? 'kg' : 'reps',
        sessions: x.points.length,
        start: round(start, 1),
        now: round(now, 1),
        best: Math.max(...scores),
        changePct: start ? round(((now - start) / start) * 100, 1) : 0,
        stalled: Math.max(...scores.slice(-3)) <= prior,
        points: x.points,
      };
    })
    .sort((a, b) => b.sessions - a.sessions || a.name.localeCompare(b.name));
}

function weeklySeries(gymDates, sessions, asOf, count) {
  const typeOn = new Map();
  for (const s of sessions) if (!typeOn.has(s.date)) typeOn.set(s.date, s.type);
  const volOn = new Map();
  for (const s of sessions) volOn.set(s.date, (volOn.get(s.date) || 0) + s.volume);
  const last = mondayOf(asOf);
  const weeks = [];
  for (let i = count - 1; i >= 0; i--) {
    const start = addDays(last, -7 * i);
    const end = addDays(start, 6);
    const w = { start, push: 0, pull: 0, legs: 0, other: 0, days: 0, volume: 0 };
    for (const d of gymDates) {
      if (d < start || d > end) continue;
      w.days++;
      // Days imported from the older gym grid have a date but no session
      // detail; they count as trained without a split.
      w[typeOn.get(d) || 'other']++;
      w.volume += volOn.get(d) || 0;
    }
    weeks.push(w);
  }
  return weeks;
}

function proteinValue(foodItems, since) {
  const by = new Map();
  for (const [date, items] of Object.entries(foodItems)) {
    if (date < since) continue;
    for (const it of items) {
      if (!it || !it.done || typeof it.name !== 'string') continue;
      const q = num(it.qty);
      if (!by.has(it.name)) by.set(it.name, { name: it.name, days: new Set(), protein: 0, kcal: 0, cost: 0 });
      const x = by.get(it.name);
      x.days.add(date);
      x.protein += num(it.protein) * q;
      x.kcal += num(it.kcal) * q;
      x.cost += num(it.price) * q;
    }
  }
  return [...by.values()]
    // Ranking a food by cost per gram of protein only means something for
    // foods that are a real protein source and were eaten more than a couple
    // of times.
    .filter((x) => x.days.size >= 3 && x.cost > 0 && x.protein / x.days.size >= 6)
    .map((x) => ({
      name: x.name,
      days: x.days.size,
      costPer10g: round((x.cost / x.protein) * 10, 1),
      proteinPer100kcal: x.kcal ? round((x.protein / x.kcal) * 100, 1) : null,
      protein: Math.round(x.protein),
    }))
    .sort((a, b) => a.costPer10g - b.costPer10g);
}

/** Numbers for one window of days ending on `end`. */
function windowStats(days, end, ctx) {
  const start = addDays(end, -(days - 1));
  const inRange = (d) => d >= start && d <= end;
  const food = ctx.foodDays.filter((f) => inRange(f.date));
  const sessions = ctx.sessions.filter((s) => inRange(s.date));
  const gym = ctx.gymDates.filter(inRange);
  const weights = Object.entries(ctx.weights)
    .filter(([d]) => inRange(d))
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const elapsed = Math.min(days, Math.max(1, daysBetween(ctx.firstFood || end, end) + 1));

  let kgPerWeek = null;
  if (weights.length >= 4 && daysBetween(weights[0][0], weights[weights.length - 1][0]) >= 7) {
    const slope = slopeOf(weights.map(([d, w]) => [daysBetween(start, d), w]));
    if (slope != null) kgPerWeek = round(slope * 7, 2);
  }
  const avgKcal = food.length ? Math.round(mean(food.map((f) => f.kcal))) : null;
  const splits = { push: 0, pull: 0, legs: 0 };
  for (const s of sessions) if (s.type in splits) splits[s.type]++;

  return {
    days,
    start,
    end,
    gymDays: gym.length,
    sessions: sessions.length,
    splits,
    volume: sessions.reduce((a, s) => a + s.volume, 0),
    foodDays: food.length,
    foodCoverage: round(food.length / elapsed, 2),
    avgKcal,
    avgProtein: food.length ? Math.round(mean(food.map((f) => f.protein))) : null,
    avgCost: food.length ? Math.round(mean(food.map((f) => f.cost))) : null,
    overGoal: food.filter((f) => f.kcal > ctx.goals.kcal).length,
    weighIns: weights.length,
    kgPerWeek,
    // Needs both streams: a trend, and enough logged food to trust the average.
    maintenance:
      kgPerWeek != null && food.length >= 10 && days >= 14
        ? Math.round((avgKcal - (kgPerWeek * KCAL_PER_KG) / 7) / 10) * 10
        : null,
    lastWeight: weights.length ? weights[weights.length - 1][1] : null,
    food,
  };
}

/**
 * The plain-language findings. Every rule has an evidence gate and says
 * nothing when the gate is not met: silence is a valid output.
 */
function highlights(w, ctx) {
  const out = [];
  const say = (tag, text) => out.push({ tag, text });
  const goals = ctx.goals;

  const recentWeeks = ctx.weeks.slice(-9, -1); // eight complete weeks
  if (recentWeeks.length === 8 && recentWeeks.some((x) => x.days > 0)) {
    const avg = round(mean(recentWeeks.map((x) => x.days)), 1);
    say('Consistency', `Averaging ${avg} workout days a week over the last 8 full weeks.`);
  }

  if (w.kgPerWeek != null) {
    const k = Math.abs(w.kgPerWeek);
    if (k < 0.05) say('Weight', `Weight is holding steady across ${w.weighIns} weigh-ins.`);
    else {
      say('Weight', `Weight is trending ${w.kgPerWeek < 0 ? 'down' : 'up'} about ${round(k, 1) || round(k, 2)} kg a week, across ${w.weighIns} weigh-ins.`);
      // Uses absolute weight for the threshold but never prints it.
      if (w.kgPerWeek < 0 && w.lastWeight && k > w.lastWeight * 0.01) {
        say('Weight', 'That is faster than 1% of body weight a week, which usually costs muscle as well as fat.');
      }
    }
  }
  if (w.maintenance != null) {
    say('Estimate', `Estimated maintenance is about ${w.maintenance} kcal a day, from intake against the weight trend. It assumes the ${w.foodDays} logged days are complete.`);
  }

  if (w.foodDays >= 3) {
    say('Calories', `Averaging ${w.avgKcal} kcal against a goal of ${goals.kcal}, over goal on ${w.overGoal} of ${w.foodDays} logged days.`);
    const gap = goals.protein - w.avgProtein;
    if (gap >= 5) say('Protein', `Protein averages ${w.avgProtein} g a day, ${gap} g short of the ${goals.protein} g goal.`);
    else say('Protein', `Protein averages ${w.avgProtein} g a day against a ${goals.protein} g goal.`);
    say('Cost', `Food costs about ₹${w.avgCost} a logged day.`);
  }

  if (w.foodDays >= 6) {
    const overall = w.overGoal / w.foodDays;
    const dow = Array.from({ length: 7 }, () => ({ n: 0, over: 0 }));
    for (const f of w.food) {
      const d = dow[parse(f.date).getUTCDay()];
      d.n++;
      if (f.kcal > goals.kcal) d.over++;
    }
    let worst = -1;
    dow.forEach((d, i) => {
      if (d.n >= 2 && d.over / d.n >= 0.5 && (worst < 0 || d.over / d.n > dow[worst].over / dow[worst].n)) worst = i;
    });
    // Worse than my own usual rate by a clear margin, or it is not a pattern.
    if (worst >= 0 && dow[worst].over / dow[worst].n > overall + 0.15) {
      say('Pattern', `${DOW[worst]} are the hardest day: over the calorie goal on ${dow[worst].over} of ${dow[worst].n}.`);
    }
  }

  const gymFood = w.food.filter((f) => f.gym);
  const restFood = w.food.filter((f) => !f.gym);
  if (gymFood.length >= 3 && restFood.length >= 3) {
    const diff = Math.round(mean(gymFood.map((f) => f.kcal)) - mean(restFood.map((f) => f.kcal)));
    if (Math.abs(diff) >= 75) {
      say('Pattern', `Eating about ${Math.abs(diff)} kcal ${diff > 0 ? 'more' : 'less'} on training days than on rest days.`);
    }
  }

  if (w.sessions >= 6) {
    const e = Object.entries(w.splits).sort((a, b) => b[1] - a[1]);
    if (e[0][1] - e[2][1] >= 2) {
      say('Balance', `${e[2][0][0].toUpperCase() + e[2][0].slice(1)} days are lagging: ${e[2][1]} sessions against ${e[0][1]} for ${e[0][0]}.`);
    }
  }

  const active = ctx.lifts.filter((l) => l.points[l.points.length - 1][0] >= w.start);
  const mover = [...active].sort((a, b) => b.changePct - a.changePct)[0];
  if (mover && mover.changePct >= 2) {
    say('Strength', `${mover.name} is the biggest mover: up ${mover.changePct}% since the first sessions, over ${mover.sessions} sessions.`);
  }
  const stalled = active.filter((l) => l.stalled).slice(0, 2);
  for (const l of stalled) say('Plateau', `${l.name} has not improved in the last 3 sessions.`);

  if (w.foodDays >= 3 && w.foodCoverage < 0.7) {
    say('Logging', `Food was logged on ${w.foodDays} of the last ${Math.round(w.foodDays / w.foodCoverage)} days, so the averages describe those days only.`);
  }
  return out;
}

/**
 * Build the public snapshot.
 * @param rows  [{ kind, id, data }] straight from the D1 records table
 * @param asOf  'YYYY-MM-DD', the last finished day to include (owner's local date)
 */
export function buildSnapshot(rows, asOf) {
  const raw = decode(rows);
  const sessions = raw.sessions
    .map(summariseSession)
    .filter((s) => s.date <= asOf && s.sets > 0)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const gymDates = [...new Set([...raw.gymdays, ...sessions.map((s) => s.date)])].filter((d) => d <= asOf).sort();
  const gymSet = new Set(gymDates);
  const foodDays = Object.keys(raw.food)
    .filter((d) => d <= asOf)
    .sort()
    .map((d) => foodDay(d, raw.food[d], gymSet))
    .filter(Boolean);
  const weightDates = Object.keys(raw.weights).filter((d) => d <= asOf).sort();
  const base = weightDates.length ? raw.weights[weightDates[0]] : 0;
  const goals = { kcal: num(raw.settings.kcalGoal) || 2000, protein: num(raw.settings.proteinGoal) || 100 };
  const lifts = liftSeries(sessions);
  const weeks = weeklySeries(gymDates, sessions, asOf, 32);

  const ctx = { sessions, gymDates, foodDays, weights: raw.weights, goals, lifts, weeks, firstFood: foodDays[0]?.date };
  const d30 = windowStats(30, asOf, ctx);
  const prev30 = windowStats(30, addDays(asOf, -30), ctx);
  const strip = ({ food, lastWeight, ...rest }) => rest;

  const allLogged = [gymDates.at(-1), foodDays.at(-1)?.date, weightDates.at(-1)].filter(Boolean).sort();
  return {
    version: 1,
    asOf,
    lastLogged: allLogged.at(-1) ?? null,
    goals,
    gymDates,
    sessions: sessions.map(({ lifts: _l, ...s }) => s),
    weeks,
    lifts,
    foodDays,
    weight: {
      // Change from the first weigh-in. The absolute figure is not published.
      points: weightDates.map((d) => [d, round(raw.weights[d] - base, 1)]),
      kgPerWeek: d30.kgPerWeek,
    },
    proteinValue: proteinValue(raw.food, addDays(asOf, -89)),
    last30: strip(d30),
    prev30: strip(prev30),
    highlights: highlights(d30, ctx),
  };
}

/**
 * The most recent Monday-to-Sunday week that is complete as of `asOf`, where
 * `asOf` is itself a finished day: a Sunday closes its own week.
 */
export function lastCompleteWeek(asOf) {
  const start = mondayOf(addDays(asOf, -6));
  return { start, end: addDays(start, 6) };
}

/**
 * Everything the weekly review is allowed to know, computed from the public
 * snapshot. The model narrates these facts and does no arithmetic of its own,
 * so every comparison it might want is already a number in here.
 */
export function weekFacts(snap, weekStart) {
  const end = addDays(weekStart, 6);
  const inWeek = (d) => d >= weekStart && d <= end;
  const priorStart = addDays(weekStart, -28);
  const inPrior = (d) => d >= priorStart && d < weekStart;

  const sessions = snap.sessions.filter((s) => inWeek(s.date));
  const priorSessions = snap.sessions.filter((s) => inPrior(s.date));
  const food = snap.foodDays.filter((f) => inWeek(f.date));
  const priorFood = snap.foodDays.filter((f) => inPrior(f.date));
  const avg = (xs, k) => (xs.length ? Math.round(mean(xs.map((x) => x[k]))) : null);
  const diff = (a, b) => (a != null && b != null ? a - b : null);

  const lifts = [];
  for (const l of snap.lifts) {
    const here = l.points.filter((p) => inWeek(p[0]));
    if (!here.length) continue;
    const before = l.points.filter((p) => p[0] < weekStart).map((p) => p[1]);
    const best = Math.max(...here.map((p) => p[1]));
    const prevBest = before.length ? Math.max(...before) : null;
    const prevLast = before.length ? before[before.length - 1] : null;
    lifts.push({
      name: l.name,
      split: l.split,
      unit: l.unit === 'kg' ? 'kg estimated one-rep max' : 'reps',
      thisWeek: best,
      previousSession: prevLast,
      changeVsPreviousSession: prevLast != null ? round(best - prevLast, 1) : null,
      allTimeBestBefore: prevBest,
      isPersonalBest: prevBest != null && before.length >= 3 && best > prevBest,
      stalled: l.stalled,
    });
  }

  const weights = snap.weight.points.filter((p) => inWeek(p[0]));
  const weightBefore = snap.weight.points.filter((p) => p[0] < weekStart);
  const kcal = avg(food, 'kcal');
  const protein = avg(food, 'protein');
  const cost = avg(food, 'cost');
  const priorWeeklyDays = round(snap.gymDates.filter(inPrior).length / 4, 1);
  const gymDays = snap.gymDates.filter(inWeek).length;

  return {
    week: { start: weekStart, end },
    training: {
      workoutDays: gymDays,
      priorFourWeekAveragePerWeek: priorWeeklyDays,
      sessions: sessions.map((s) => ({ date: s.date, split: s.type, exercises: s.exercises, sets: s.sets, volumeKg: s.volume })),
      totalVolumeKg: sessions.reduce((a, s) => a + s.volume, 0),
      priorFourWeekAverageVolumeKg: Math.round(priorSessions.reduce((a, s) => a + s.volume, 0) / 4),
      personalBests: lifts.filter((l) => l.isPersonalBest).map((l) => l.name),
      lifts,
    },
    nutrition: {
      loggedDays: food.length,
      goals: snap.goals,
      avgKcal: kcal,
      avgKcalVsGoal: diff(kcal, snap.goals.kcal),
      avgKcalVsPriorFourWeeks: diff(kcal, avg(priorFood, 'kcal')),
      avgProteinG: protein,
      avgProteinVsGoal: diff(protein, snap.goals.protein),
      avgProteinVsPriorFourWeeks: diff(protein, avg(priorFood, 'protein')),
      avgCostInr: cost,
      daysOverKcalGoal: food.filter((f) => f.kcal > snap.goals.kcal).length,
      priorFourWeekLoggedDays: priorFood.length,
    },
    weight: {
      weighIns: weights.length,
      // Relative to the first weigh-in on record, not an absolute weight.
      changeDuringWeekKg:
        weights.length && weightBefore.length ? round(weights[weights.length - 1][1] - weightBefore[weightBefore.length - 1][1], 1) : null,
      thirtyDayTrendKgPerWeek: snap.weight.kgPerWeek,
    },
    hasData: gymDays > 0 || food.length > 0,
  };
}

/** Every number that appears anywhere in a facts object, as printable strings. */
export function allowedNumbers(facts) {
  const out = new Set();
  const add = (n) => {
    const a = Math.abs(n);
    for (const v of [a, Math.round(a), round(a, 1), round(a, 2)]) out.add(String(v));
  };
  const walk = (v) => {
    if (typeof v === 'number' && Number.isFinite(v)) add(v);
    else if (typeof v === 'string') for (const m of v.match(/\d+(?:\.\d+)?/g) || []) add(Number(m));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(facts);
  return out;
}

/**
 * Numbers in a piece of generated text that are not in the facts it was
 * given. An empty list means every figure in the text can be traced.
 */
export function untracedNumbers(text, facts) {
  const ok = allowedNumbers(facts);
  const found = String(text).replace(/(\d),(?=\d{3})/g, '$1').match(/\d+(?:\.\d+)?/g) || [];
  return [...new Set(found.filter((n) => !ok.has(String(Number(n)))))];
}
