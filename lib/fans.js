// The crowd. Fans join from their phones, predict, react and vote.
// ClickHouse is the game server: every tap is a row in fan_events, materialized views keep the
// vote tallies and the noise meter live, and payouts are a single INSERT ... SELECT.
const m = require('./match');
const ch = require('./clickhouse');
const engine = require('./engine');

const VOTE_MS = 25000; // predictions take votes for 25 real seconds
const POLL_MS = 28000; // the sub poll takes votes for 28 real seconds
const PRED_WINDOW = 10 * 60; // a prediction covers the next 10 match minutes
const EMOJIS = ['🔥', '👏', '😱', '😂', '😤', '😢'];
const REACT_MS = 10000; // a reaction window stays open for 10 real seconds after a big moment
// how a simulated crowd feels about each kind of moment (weights in EMOJIS order)
const MOODS = {
  joy: [45, 30, 10, 8, 2, 5], pain: [3, 5, 22, 5, 25, 40], anger: [10, 4, 15, 6, 55, 10],
  shock: [8, 4, 45, 12, 21, 10], clap: [20, 55, 5, 10, 5, 5], neutral: [20, 25, 20, 15, 10, 10],
};
const STAND = 24000;

const st = { fans: new Map(), preds: [], poll: null, seq: 0, standFilled: false, noise: [], lastCrowd: null, rw: null, lastReaction: null };
let broadcast = () => {};
const changed = () => {};

// ---------------------------------------------------------------- ClickHouse tables for the crowd
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS fan_events (
     ts DateTime64(3) DEFAULT now64(3), t UInt32, fan String, kind LowCardinality(String),
     target String, choice String, simulated UInt8 DEFAULT 0
   ) ENGINE = MergeTree ORDER BY (kind, target, ts)`,
  `CREATE TABLE IF NOT EXISTS vote_tally (target String, choice String, votes UInt64) ENGINE = SummingMergeTree ORDER BY (target, choice)`,
  `CREATE MATERIALIZED VIEW IF NOT EXISTS vote_tally_mv TO vote_tally AS
   SELECT target, choice, count() AS votes FROM fan_events WHERE kind IN ('predict', 'vote') GROUP BY target, choice`,
  `CREATE TABLE IF NOT EXISTS crowd_noise (second DateTime, emoji String, n UInt64) ENGINE = SummingMergeTree ORDER BY (second, emoji)`,
  `CREATE MATERIALIZED VIEW IF NOT EXISTS crowd_noise_mv TO crowd_noise AS
   SELECT toDateTime(ts) AS second, choice AS emoji, count() AS n FROM fan_events WHERE kind = 'react' GROUP BY second, emoji`,
  `CREATE TABLE IF NOT EXISTS fan_points (fan String, points Int64, reason String, ts DateTime64(3) DEFAULT now64(3)) ENGINE = MergeTree ORDER BY fan`,
];
let ready = null;
const init = () => (ready ??= (async () => { await ch.init(); for (const s of SCHEMA) await ch.query(s); })());
let buffer = [];
setInterval(() => {
  if (!buffer.length || !ch.enabled()) { buffer = []; return; }
  const rows = buffer; buffer = [];
  ch.enqueue(async () => { await init(); await ch.insert('fan_events', rows); });
}, 500).unref();
const log = (row) => { if (ch.enabled()) buffer.push({ simulated: 0, target: '', choice: '', ...row }); };
const q = (s) => s.replace(/'/g, ''); // ids we generate ourselves; strip quotes anyway

// ---------------------------------------------------------------- fans
function join(name, t) {
  let base = String(name || '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 16) || 'Fan';
  let id = base, k = 2;
  while (st.fans.has(id)) id = `${base}${k++}`;
  st.fans.set(id, { id, points: 0, joined: Date.now(), lastReacts: [] });
  log({ t: Math.floor(t), fan: id, kind: 'join' });
  return { fan: id };
}
const fanOf = (id) => st.fans.get(id);

function react(id, emoji, t) {
  const f = fanOf(id); if (!f || !EMOJIS.includes(emoji)) return { ok: false };
  const now = Date.now();
  f.lastReacts = f.lastReacts.filter((x) => now - x < 1000);
  if (f.lastReacts.length >= 6) return { ok: false, slow: true };
  f.lastReacts.push(now);
  st.noise.push(now);
  const w = st.rw && st.rw.status === 'open' ? st.rw : null;
  if (w) { w.counts[emoji] = (w.counts[emoji] || 0) + 1; if (!w.fans.has(id)) { w.fans.add(id); f.points += 10; } }
  log({ t: Math.floor(t), fan: id, kind: 'react', target: w ? w.id : '', choice: emoji });
  broadcast('react', { emoji, fan: id });
  return { ok: true };
}

// ---------------------------------------------------------------- live reactions: big moment -> crowd reacts -> top emoji on screen
const REACT_TYPES = new Set(['goal', 'yellow_card', 'substitution', 'tactic', 'half_time', 'full_time']);
function moodOf(e) {
  if (e.type === 'goal') return e.team === 'home' ? 'joy' : 'pain';
  if (e.type === 'yellow_card') return e.team === 'home' ? 'anger' : 'joy';
  if (e.type === 'turnover') return 'shock';
  if (e.type === 'substitution') return e.team === 'home' ? 'clap' : 'neutral';
  return 'neutral';
}
function maybeOpenReaction(e) {
  const bigTurnover = e.type === 'turnover' && e.team === 'home' && e.secondary; // the scripted Okafor giveaways
  if (!REACT_TYPES.has(e.type) && !bigTurnover) return;
  if (st.rw && st.rw.status === 'open' && e.type !== 'goal') return; // one window at a time; a goal takes over
  const label = `${e.display} ${e.type === 'goal' ? (e.team === 'home' ? 'FULHAM GOAL' : 'THAMES GOAL') : e.type === 'yellow_card' ? 'YELLOW CARD' : e.type === 'substitution' ? 'SUBSTITUTION' : e.type === 'turnover' ? 'GIVEN AWAY' : e.type === 'tactic' ? 'TACTICAL SWITCH' : e.type === 'half_time' ? 'HALF TIME' : 'FULL TIME'}`;
  const w = { id: `rx${++st.seq}_${Date.now() % 100000}`, label, mood: moodOf(e), status: 'open', ends: Date.now() + REACT_MS, counts: {}, fans: new Set() };
  st.rw = w;
  broadcast('reaction-open', { id: w.id, label, secs: REACT_MS / 1000, emojis: EMOJIS });
  if (st.standFilled) reactWave(w);
  setTimeout(() => resolveReaction(w), REACT_MS);
}
function reactWave(w) {
  if (!ch.enabled()) return;
  const wts = MOODS[w.mood]; const cum = []; wts.reduce((a, x, i) => (cum[i] = a + x), 0);
  const pick = `multiIf(${cum.slice(0, -1).map((c, i) => `r < ${c}, '${EMOJIS[i]}'`).join(', ')}, '${EMOJIS.at(-1)}')`;
  const n = 2000 + Math.floor(Math.random() * 2500);
  for (let k = 0; k < 3; k++) setTimeout(() => ch.enqueue(async () => {
    await init();
    await ch.query(`INSERT INTO fan_events (t, fan, kind, target, choice, simulated) SELECT 0, concat('sim_', toString(rand() % ${STAND})), 'react', '${q(w.id)}', ${pick}, 1 FROM (SELECT rand() % 100 AS r FROM numbers(${n}))`);
  }), 800 + k * 2500);
}
async function resolveReaction(w) {
  if (st.rw !== w) return;
  w.status = 'resolved';
  let counts = w.counts, ms = null, source = 'memory';
  if (ch.enabled()) {
    try {
      await init(); await new Promise((r) => setTimeout(r, 700)); // let buffered taps land
      const r = await ch.select(`SELECT choice, count() AS n FROM fan_events WHERE kind = 'react' AND target = '${q(w.id)}' GROUP BY choice ORDER BY n DESC`);
      if (r.rows.length) { counts = Object.fromEntries(r.rows.map((x) => [x.choice, Number(x.n)])); ms = r.ms; source = 'clickhouse'; }
      // +10 to every real fan who reacted, in one query
      await ch.query(`INSERT INTO fan_points (fan, points, reason) SELECT DISTINCT fan, 10, '${q(w.id)}' FROM fan_events WHERE kind = 'react' AND target = '${q(w.id)}' AND simulated = 0`);
      engine.emit('engine', { svc: 'clickhouse', state: 'done', ms: r.ms, detail: `crowd reaction counted · ${r.rows_read ?? '?'} rows` });
    } catch (e) { console.error('[fans reaction]', e.message); }
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  const res = { id: w.id, label: w.label, total, emoji: top ? top[0] : null, pct: top ? Math.round((100 * top[1]) / total) : 0, counts, source, ms };
  st.lastReaction = res;
  broadcast('reaction-result', res);
}

// ---------------------------------------------------------------- predictions (Twitch-style)
const openPred = () => st.preds.find((p) => p.status !== 'resolved');
function openPrediction(t, reason) {
  if (openPred() || t > m.TOTAL_SECONDS - PRED_WINDOW) return;
  const p = {
    id: `pred${++st.seq}_${Date.now() % 100000}`, question: 'Will Thames score in the next 10 minutes?', reason,
    t_open: t, t_resolve: t + PRED_WINDOW, closes_at: Date.now() + VOTE_MS, status: 'open', votes: new Map(), outcome: null, winners: null,
  };
  st.preds.push(p);
  broadcast('prediction-open', { id: p.id, question: p.question, reason });
  if (st.standFilled) standWave('predict', p.id);
}
function predict(id, pid, choice, t) {
  const p = st.preds.find((x) => x.id === pid);
  if (!fanOf(id) || !p || p.status !== 'open' || !['yes', 'no'].includes(choice) || p.votes.has(id)) return { ok: false };
  p.votes.set(id, choice);
  log({ t: Math.floor(t), fan: id, kind: 'predict', target: p.id, choice });
  return { ok: true };
}
async function resolvePrediction(p, outcome) {
  p.status = 'resolved'; p.outcome = outcome;
  for (const [fan, c] of p.votes) if (c === outcome) { const f = fanOf(fan); if (f) f.points += 100; }
  p.winners = [...p.votes.values()].filter((c) => c === outcome).length;
  if (ch.enabled()) {
    try {
      await init(); await new Promise((r) => setTimeout(r, 600)); // let buffered votes land
      const t0 = Date.now();
      await ch.query(`INSERT INTO fan_points (fan, points, reason) SELECT fan, 100, '${q(p.id)}' FROM fan_events WHERE kind = 'predict' AND target = '${q(p.id)}' AND choice = '${outcome}'`);
      const r = await ch.select(`SELECT count() AS n FROM fan_points WHERE reason = '${q(p.id)}'`);
      p.winners = Number(r.rows[0].n);
      engine.emit('engine', { svc: 'clickhouse', state: 'done', ms: Date.now() - t0, detail: `paid ${p.winners.toLocaleString('en-GB')} fans in one query` });
    } catch (e) { console.error('[fans payout]', e.message); }
  }
  broadcast('prediction-resolved', { id: p.id, outcome, winners: p.winners });
}

// ---------------------------------------------------------------- the sub poll: crowd vs machine vs manager
function openPoll(t, scenarios) {
  if (st.poll || !scenarios.length) return null;
  st.poll = {
    id: `poll${++st.seq}_${Date.now() % 100000}`, question: 'Who should come on?', status: 'open', closes_at: Date.now() + POLL_MS,
    options: scenarios.map((s) => ({ key: s.on_id || 'none', label: s.on ? `${s.on.split(' ').slice(-1)[0]} for ${s.off.split(' ').slice(-1)[0]}` : 'No change', on: s.on || null, on_id: s.on_id || null, off: s.off || null })),
    votes: new Map(), machine: null, winner: null, winners: null,
  };
  broadcast('poll-open', { id: st.poll.id });
  if (st.standFilled) standWave('vote', st.poll.id);
  return st.poll;
}
function setMachine(result) {
  if (!st.poll || !result?.results) return;
  st.poll.machine = Object.fromEntries(result.results.map((r) => [r.on_id || 'none', Math.round((r.win + r.draw) * 100)]));
  st.poll.machine_source = result.source;
}
function vote(id, pollId, key, t) {
  const p = st.poll;
  if (!fanOf(id) || !p || p.id !== pollId || p.status !== 'open' || !p.options.some((o) => o.key === key) || p.votes.has(id)) return { ok: false };
  p.votes.set(id, key);
  log({ t: Math.floor(t), fan: id, kind: 'vote', target: p.id, choice: key });
  return { ok: true };
}
async function resolvePoll(subEvent) {
  const p = st.poll; if (!p || p.status === 'resolved') return;
  const opt = p.options.find((o) => o.on === subEvent.player_name);
  p.status = 'resolved'; p.winner = opt ? opt.key : null; p.manager = `${subEvent.player_name} for ${subEvent.secondary_name}`;
  if (opt) for (const [fan, k] of p.votes) if (k === opt.key) { const f = fanOf(fan); if (f) f.points += 150; }
  p.winners = opt ? [...p.votes.values()].filter((k) => k === opt.key).length : 0;
  if (opt && ch.enabled()) {
    try {
      await init(); await new Promise((r) => setTimeout(r, 600));
      await ch.query(`INSERT INTO fan_points (fan, points, reason) SELECT fan, 150, '${q(p.id)}' FROM fan_events WHERE kind = 'vote' AND target = '${q(p.id)}' AND choice = '${q(opt.key)}'`);
      const r = await ch.select(`SELECT count() AS n FROM fan_points WHERE reason = '${q(p.id)}'`);
      p.winners = Number(r.rows[0].n);
    } catch (e) { console.error('[fans poll payout]', e.message); }
  }
  broadcast('poll-resolved', { id: p.id, winner: p.winner, manager: p.manager, winners: p.winners });
}

// ---------------------------------------------------------------- the match drives the game
function tick(t, freshEvents) {
  const now = Date.now();
  for (const e of freshEvents) maybeOpenReaction(e);
  for (const p of st.preds) {
    if (p.status === 'resolved') continue;
    if (p.status === 'open' && now > p.closes_at) p.status = 'locked';
    const goal = freshEvents.find((e) => e.type === 'goal' && e.team === 'away' && e.t > p.t_open && e.t <= p.t_resolve);
    if (goal) resolvePrediction(p, 'yes');
    else if (t >= p.t_resolve) resolvePrediction(p, 'no');
  }
  if (st.poll && st.poll.status === 'open' && now > st.poll.closes_at) st.poll.status = 'locked';
  const sub = freshEvents.find((e) => e.type === 'substitution' && e.team === 'home');
  if (sub && st.poll && st.poll.status !== 'resolved') resolvePoll(sub);
}
function reset() {
  st.preds = []; st.poll = null; st.rw = null; st.lastReaction = null;
  for (const f of st.fans.values()) f.points = 0;
}
const hasPoll = () => !!st.poll;
// a fresh crowd for a fresh demo: wipe the ClickHouse crowd tables, keep the phones that are already in
async function wipe() {
  st.standFilled = false; st.noise = []; buffer = [];
  for (const f of st.fans.values()) f.points = 0;
  if (!ch.enabled()) return;
  await init();
  for (const t of ['fan_events', 'vote_tally', 'crowd_noise', 'fan_points']) await ch.query(`TRUNCATE TABLE IF EXISTS ${t}`);
  if (st.fans.size) await ch.insert('fan_events', [...st.fans.keys()].map((fan) => ({ t: 0, fan, kind: 'join', target: '', choice: '', simulated: 0 })));
}

// ---------------------------------------------------------------- 24,000 fans, generated inside ClickHouse
async function standWave(kind, target) {
  if (!ch.enabled()) return;
  const sql = kind === 'predict'
    ? (lo, hi) => `INSERT INTO fan_events (t, fan, kind, target, choice, simulated) SELECT 0, concat('sim_', toString(number)), 'predict', '${q(target)}', if(rand() % 100 < 63, 'yes', 'no'), 1 FROM numbers(${lo}, ${hi - lo})`
    : (lo, hi) => {
      const keys = st.poll.options.map((o) => `'${q(o.key)}'`);
      // 45% back the first sub option (the most tired player's replacement), the rest spread evenly
      return `INSERT INTO fan_events (t, fan, kind, target, choice, simulated) SELECT 0, concat('sim_', toString(number)), 'vote', '${q(target)}', arrayElement([${keys.join(', ')}], 1 + if(rand() % 100 < 45, ${Math.min(1, keys.length - 1)}, rand() % ${keys.length})), 1 FROM numbers(${lo}, ${hi - lo})`;
    };
  // three waves so the bar visibly fills
  for (let w = 0; w < 3; w++) {
    setTimeout(() => ch.enqueue(async () => { await init(); await ch.query(sql((w * STAND) / 3, ((w + 1) * STAND) / 3)); }), 1500 + w * 2500);
  }
}
async function fillStand(t) {
  if (!ch.enabled()) return { ok: false, error: 'needs ClickHouse' };
  await init();
  const t0 = Date.now();
  engine.emit('engine', { svc: 'clickhouse', state: 'busy', detail: `generating ${STAND.toLocaleString('en-GB')} fans` });
  await ch.query(`INSERT INTO fan_events (t, fan, kind, simulated) SELECT ${Math.floor(t)}, concat('sim_', toString(number)), 'join', 1 FROM numbers(${STAND})`);
  await ch.query(`INSERT INTO fan_events (t, fan, kind, choice, simulated) SELECT ${Math.floor(t)}, concat('sim_', toString(number % ${STAND})), 'react', arrayElement([${EMOJIS.map((e) => `'${e}'`).join(', ')}], 1 + rand() % ${EMOJIS.length}), 1 FROM numbers(60000)`);
  st.standFilled = true;
  const p = openPred(); if (p) standWave('predict', p.id);
  if (st.rw && st.rw.status === 'open') reactWave(st.rw);
  if (st.poll && st.poll.status !== 'resolved') standWave('vote', st.poll.id);
  const ms = Date.now() - t0;
  engine.emit('engine', { svc: 'clickhouse', state: 'done', ms, detail: `${STAND.toLocaleString('en-GB')} fans + 60,000 reactions inserted` });
  return { ok: true, ms, fans: STAND, rows: STAND + 60000 };
}

// ---------------------------------------------------------------- crowd snapshot (from ClickHouse, else memory)
function memTally(map) { const out = {}; for (const c of map.values()) out[c] = (out[c] || 0) + 1; return out; }
async function crowd() {
  const now = Date.now();
  st.noise = st.noise.filter((x) => now - x < 10000);
  const pred = openPred() || st.preds.at(-1) || null;
  const poll = st.poll;
  let tallies = {}, noise = st.noise.length, fans = st.fans.size, leaderboard = null, source = 'memory', ms = null;
  if (pred) tallies[pred.id] = memTally(pred.votes);
  if (poll) tallies[poll.id] = memTally(poll.votes);
  if (ch.enabled()) {
    try {
      await init();
      const t0 = Date.now();
      const ids = [pred?.id, poll?.id].filter(Boolean).map((x) => `'${q(x)}'`);
      const [tal, noi, cnt, lb] = await Promise.all([
        ids.length ? ch.select(`SELECT target, choice, sum(votes) AS v FROM vote_tally WHERE target IN (${ids.join(', ')}) GROUP BY target, choice`) : { rows: [] },
        ch.select(`SELECT sum(n) AS n FROM crowd_noise WHERE second >= now() - 10`),
        ch.select(`SELECT uniq(fan) AS n FROM fan_events WHERE kind = 'join'`),
        ch.select(`SELECT fan, sum(points) AS p FROM fan_points WHERE NOT startsWith(fan, 'sim_') GROUP BY fan ORDER BY p DESC, fan LIMIT 5`),
      ]);
      tallies = {};
      for (const r of tal.rows) { tallies[r.target] ??= {}; tallies[r.target][r.choice] = Number(r.v); }
      noise = Number(noi.rows[0]?.n || 0); fans = Number(cnt.rows[0]?.n || 0);
      leaderboard = lb.rows.map((r) => ({ fan: r.fan, points: Number(r.p) }));
      source = 'clickhouse'; ms = Date.now() - t0;
    } catch (e) { console.error('[fans crowd]', e.message); }
  }
  leaderboard ??= [...st.fans.values()].filter((f) => f.points > 0).sort((a, b) => b.points - a.points).slice(0, 5).map((f) => ({ fan: f.id, points: f.points }));
  const level = noise >= 20000 ? 5 : noise >= 2000 ? 4 : noise >= 200 ? 3 : noise >= 40 ? 2 : noise >= 5 ? 1 : 0;
  return {
    source, ms, fans, real_fans: st.fans.size, stand_filled: st.standFilled, noise, level, leaderboard,
    reaction: st.rw && { id: st.rw.id, label: st.rw.label, status: st.rw.status, closes_in: Math.max(0, Math.ceil((st.rw.ends - now) / 1000)) },
    last_reaction: st.lastReaction,
    prediction: pred && { id: pred.id, question: pred.question, status: pred.status, closes_in: Math.max(0, Math.ceil((pred.closes_at - now) / 1000)), yes: tallies[pred.id]?.yes || 0, no: tallies[pred.id]?.no || 0, outcome: pred.outcome, winners: pred.winners },
    poll: poll && {
      id: poll.id, question: poll.question, status: poll.status, closes_in: Math.max(0, Math.ceil((poll.closes_at - now) / 1000)), winner: poll.winner, manager: poll.manager, winners: poll.winners, machine_source: poll.machine_source,
      options: poll.options.map((o) => ({ ...o, votes: tallies[poll.id]?.[o.key] || 0, machine: poll.machine?.[o.key] ?? null })),
    },
  };
}
const me = (id) => { const f = fanOf(id); if (!f) return null; const rank = [...st.fans.values()].sort((a, b) => b.points - a.points).findIndex((x) => x.id === id) + 1; return { fan: id, points: f.points, rank, of: st.fans.size }; };

module.exports = {
  EMOJIS, setBroadcast: (fn) => (broadcast = fn), wipe, join, react, predict, vote, openPrediction, openPoll, setMachine, hasPoll, tick, reset, fillStand, crowd, me,
};
