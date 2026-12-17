// ClickHouse over its HTTP interface (no dependencies). Optional: off unless CLICKHOUSE_URL is set.
//
// Live pipeline:
//   replay ──► match_events, player_minutes, team_minutes      (raw stream, one row per event / player-minute)
//                        │ materialized views, updated on every insert
//                        ▼
//              player_rounds, team_rounds                       (AggregatingMergeTree, one row per 5-minute "round")
//   moments  ◄── every Moment Machine card
//
// Reads: risk inputs (from player_rounds), round history strip (team_rounds + events + moments),
//        "Called it" (ASOF JOIN: each goal against the latest warning before it).
const m = require('./match');
const engine = require('./engine');

const URL_ = () => (process.env.CLICKHOUSE_URL || '').replace(/\/$/, '');
const DB = () => process.env.CLICKHOUSE_DB || 'default';
const enabled = () => !!URL_();
const auth = () => 'Basic ' + Buffer.from(`${process.env.CLICKHOUSE_USER || 'default'}:${process.env.CLICKHOUSE_PASSWORD || ''}`).toString('base64');

async function query(sql, body) {
  const t0 = Date.now();
  const r = await fetch(`${URL_()}/?database=${encodeURIComponent(DB())}&query=${encodeURIComponent(sql)}`, {
    method: 'POST', headers: { Authorization: auth() }, body: body ?? undefined, signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`ClickHouse ${r.status}: ${text.slice(0, 300)}`);
  return { text, ms: Date.now() - t0 };
}
async function insert(table, rows) {
  if (!rows.length) return;
  await query(`INSERT INTO ${table} FORMAT JSONEachRow`, rows.map((r) => JSON.stringify(r)).join('\n'));
  engine.emit('ingest', rows.length);
}
// returns rows plus what ClickHouse reports about the query, for the "show the SQL" panel
async function select(sql) {
  const clean = sql.replace(/\n\s+/g, '\n  ').trim();
  const { text, ms } = await query(`${clean}\nFORMAT JSON`);
  const d = JSON.parse(text);
  return { rows: d.data, ms, server_ms: Math.round((d.statistics?.elapsed || 0) * 1000 * 10) / 10, rows_read: d.statistics?.rows_read || 0, sql: clean };
}

// ---------------------------------------------------------------- rounds (5-minute blocks, like rounds in a Valorant match)
const roundOfRec = (rec) => (rec.half === 1 ? Math.min(8, Math.floor((rec.minute - 1) / 5)) : 9 + Math.min(8, Math.floor((rec.minute - 46) / 5)));
const roundOfIndex = (i) => roundOfRec(m.data.minutes[Math.max(0, Math.min(m.data.minutes.length - 1, i))]);
function roundLabel(r) {
  if (r < 9) return `${r * 5}-${r === 8 ? '45+' : r * 5 + 5}`;
  const s = 45 + (r - 9) * 5;
  return `${s}-${r === 17 ? '90+' : s + 5}`;
}
const ROUND_START_T = Array.from({ length: 18 }, (_, r) => m.data.minutes.findIndex((rec) => roundOfRec(rec) === r) * 60);

// ---------------------------------------------------------------- schema
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS match_events (
     t UInt32, display String, type LowCardinality(String), team LowCardinality(String),
     player String, secondary String, outcome String, xg Float32, text String, announcement String,
     inserted_at DateTime64(3) DEFAULT now64(3)
   ) ENGINE = MergeTree ORDER BY t`,
  `CREATE TABLE IF NOT EXISTS player_minutes (
     i UInt16, minute UInt8, half UInt8, player_id String, player String, team LowCardinality(String),
     position LowCardinality(String), stamina Float32, distance_km Float32, sprints UInt8, passes UInt8,
     passes_completed UInt8, duels_won UInt8, duels_lost UInt8, tackles UInt8
   ) ENGINE = MergeTree ORDER BY (player_id, i)`,
  `CREATE TABLE IF NOT EXISTS team_minutes (
     i UInt16, minute UInt8, half UInt8, team LowCardinality(String), possession Float32, passes UInt16,
     passes_completed UInt16, mid_duels_won UInt16, mid_duels_lost UInt16
   ) ENGINE = MergeTree ORDER BY (team, i)`,
  `ALTER TABLE match_events ADD COLUMN IF NOT EXISTS round UInt8`,
  `ALTER TABLE player_minutes ADD COLUMN IF NOT EXISTS round UInt8`,
  `ALTER TABLE team_minutes ADD COLUMN IF NOT EXISTS round UInt8`,
  `CREATE TABLE IF NOT EXISTS moments (
     t UInt32, round UInt8, clock String, headline String, alert LowCardinality(String),
     top_player String, top_risk UInt8, card String, inserted_at DateTime64(3) DEFAULT now64(3)
   ) ENGINE = MergeTree ORDER BY t`,
  // per-player load per round, kept up to date by a materialized view on every insert
  `CREATE TABLE IF NOT EXISTS player_rounds (
     player LowCardinality(String), team LowCardinality(String), position LowCardinality(String), round UInt8,
     minutes AggregateFunction(count), distance AggregateFunction(sum, Float32), sprints AggregateFunction(sum, UInt8),
     duels_won AggregateFunction(sum, UInt8), duels_lost AggregateFunction(sum, UInt8),
     stamina AggregateFunction(argMax, Float32, UInt16)
   ) ENGINE = AggregatingMergeTree ORDER BY (player, team, position, round)`,
  `CREATE MATERIALIZED VIEW IF NOT EXISTS player_rounds_mv TO player_rounds AS
   SELECT player, team, position, round,
          countState() AS minutes, sumState(distance_km) AS distance, sumState(sprints) AS sprints,
          sumState(duels_won) AS duels_won, sumState(duels_lost) AS duels_lost, argMaxState(stamina, i) AS stamina
   FROM player_minutes GROUP BY player, team, position, round`,
  // per-team control of each round
  `CREATE TABLE IF NOT EXISTS team_rounds (
     team LowCardinality(String), round UInt8,
     minutes AggregateFunction(count), possession AggregateFunction(avg, Float32),
     duels_won AggregateFunction(sum, UInt16), duels_lost AggregateFunction(sum, UInt16)
   ) ENGINE = AggregatingMergeTree ORDER BY (team, round)`,
  `CREATE MATERIALIZED VIEW IF NOT EXISTS team_rounds_mv TO team_rounds AS
   SELECT team, round, countState() AS minutes, avgState(possession) AS possession,
          sumState(mid_duels_won) AS duels_won, sumState(mid_duels_lost) AS duels_lost
   FROM team_minutes GROUP BY team, round`,
];
const TABLES = ['match_events', 'player_minutes', 'team_minutes', 'moments', 'player_rounds', 'team_rounds'];

const byId = Object.fromEntries(m.players.map((p) => [p.id, p]));
const eventRow = (e) => ({
  t: e.t, round: roundOfIndex(e.index), display: e.display, type: e.type, team: e.team || '', player: e.player_name || '', secondary: e.secondary_name || '',
  outcome: e.outcome || '', xg: e.xg || 0, text: e.text, announcement: e.announcement || '',
});
function minuteRows(i) {
  const rec = m.data.minutes[i];
  const round = roundOfRec(rec);
  const players = Object.entries(rec.players).map(([id, s]) => ({
    i, round, minute: rec.minute, half: rec.half, player_id: id, player: byId[id].name, team: byId[id].team, position: byId[id].pos, ...s,
  }));
  const teams = ['home', 'away'].map((team) => ({ i, round, minute: rec.minute, half: rec.half, team, ...rec.team[team] }));
  return { players, teams };
}

let ready = null;
function init() {
  if (!enabled()) return Promise.resolve(false);
  ready ??= (async () => { for (const s of SCHEMA) await query(s); return true; })();
  return ready;
}
// queue so inserts stay in order and never overlap a resync
let chain = Promise.resolve();
const enqueue = (fn) => (chain = chain.then(fn).catch((e) => console.error('[clickhouse]', e.message)));

function onEvents(events) { if (enabled() && events.length) enqueue(async () => { await init(); await insert('match_events', events.map(eventRow)); }); }
function onMinutes(from, to) { // minute indices [from, to)
  if (!enabled() || to <= from) return;
  enqueue(async () => {
    await init();
    const p = [], t = [];
    for (let i = from; i < to; i++) { const r = minuteRows(i); p.push(...r.players); t.push(...r.teams); }
    await insert('player_minutes', p); await insert('team_minutes', t);
  });
}
function onMoment(mo) {
  if (!enabled()) return;
  const top = mo.risk?.[0] || {};
  enqueue(async () => {
    await init();
    await insert('moments', [{
      t: Math.floor(mo.t), round: roundOfIndex(Math.floor(mo.t / 60)), clock: mo.clock, headline: mo.card?.headline || '',
      alert: mo.card?.alert || 'none', top_player: top.player || '', top_risk: Math.min(255, top.risk || 0), card: JSON.stringify(mo.card || {}),
    }]);
  });
}
function resync(t) { // replay jumped: make ClickHouse mirror the match up to t
  if (!enabled()) return;
  enqueue(async () => { await init(); for (const tbl of TABLES) await query(`TRUNCATE TABLE ${tbl}`); engine.emit('ingest-reset'); });
  onEvents(m.eventsUntil(t));
  onMinutes(0, Math.floor(t / 60));
}

// ---------------------------------------------------------------- reads
// Injury-risk inputs for every player, read from the materialized view
async function riskInputs(t) {
  await chain;
  const now = Math.floor(t / 60);
  const cut = roundOfIndex(Math.max(0, now - 10));
  return select(`
    SELECT player, any(team) AS team, any(position) AS position,
           argMax(st, round) AS stamina, sum(mins) AS minutes_played,
           sum(dist) / greatest(sum(mins), 1) AS dist_per_min_match,
           sumIf(dist, round >= ${cut}) / greatest(sumIf(mins, round >= ${cut}), 1) AS dist_per_min_last10,
           toUInt32(sumIf(dw + dl, round >= ${cut})) AS duels_last10,
           toUInt32(sumIf(dl, round >= ${cut})) AS duels_lost_last10,
           toUInt32(sumIf(spr, round >= ${cut})) AS sprints_last10
    FROM (
      SELECT player, team, position, round,
             countMerge(minutes) AS mins, sumMerge(distance) AS dist, sumMerge(sprints) AS spr,
             sumMerge(duels_won) AS dw, sumMerge(duels_lost) AS dl, argMaxMerge(stamina) AS st
      FROM player_rounds GROUP BY player, team, position, round
    )
    GROUP BY player`);
}

// Round history strip + "Called it"
async function rounds() {
  await chain;
  const [control, goals, warnings, called] = await Promise.all([
    select(`
      SELECT round, team, countMerge(minutes) AS mins, round(avgMerge(possession) * 100, 1) AS possession,
             toUInt32(sumMerge(duels_won)) AS duels_won, toUInt32(sumMerge(duels_lost)) AS duels_lost
      FROM team_rounds GROUP BY round, team ORDER BY round, team`),
    select(`SELECT round, team, groupArray(display) AS goals FROM match_events WHERE type = 'goal' GROUP BY round, team`),
    select(`SELECT round, max(alert = 'danger') AS danger, count() AS n FROM moments WHERE alert IN ('warning', 'danger') GROUP BY round`),
    select(`
      SELECT g.display AS goal_minute, g.team AS goal_team, g.player AS scorer, g.round AS round,
             m.clock AS warned_at, m.headline AS warning, m.top_player AS flagged, g.t - m.t AS seconds_before
      FROM (SELECT 1 AS k, t, round, display, team, player FROM match_events WHERE type = 'goal') AS g
      ASOF LEFT JOIN (SELECT 1 AS k, t, clock, headline, top_player FROM moments WHERE alert IN ('warning', 'danger')) AS m
      ON g.k = m.k AND g.t > m.t
      ORDER BY g.t`),
  ]);
  return buildRounds(control.rows, goals.rows, warnings.rows, called.rows, {
    source: 'clickhouse', ms: Math.max(control.ms, goals.ms, warnings.ms, called.ms),
    server_ms: Math.round((control.server_ms + goals.server_ms + warnings.server_ms + called.server_ms) * 10) / 10,
    rows_read: control.rows_read + goals.rows_read + warnings.rows_read + called.rows_read,
    sql: [control.sql, called.sql],
  });
}

// local fallback, same output shape
function roundsLocal(t, moments) {
  const control = [], goals = [], warnings = [], called = [];
  const acc = {};
  for (const rec of m.data.minutes.slice(0, Math.floor(t / 60))) {
    const r = roundOfRec(rec);
    for (const team of ['home', 'away']) {
      const k = `${r}-${team}`;
      acc[k] ??= { round: r, team, mins: 0, p: 0, duels_won: 0, duels_lost: 0 };
      acc[k].mins++; acc[k].p += rec.team[team].possession; acc[k].duels_won += rec.team[team].mid_duels_won; acc[k].duels_lost += rec.team[team].mid_duels_lost;
    }
  }
  for (const a of Object.values(acc)) control.push({ ...a, possession: Math.round((a.p / a.mins) * 1000) / 10 });
  const evs = m.eventsUntil(t).filter((e) => e.type === 'goal');
  for (const e of evs) goals.push({ round: roundOfIndex(e.index), team: e.team, goals: [e.display] });
  const warns = moments.filter((mo) => ['warning', 'danger'].includes(mo.card?.alert));
  for (const mo of warns) warnings.push({ round: roundOfIndex(Math.floor(mo.t / 60)), danger: mo.card.alert === 'danger' ? 1 : 0, n: 1 });
  for (const e of evs) {
    const w = warns.filter((mo) => mo.t < e.t).at(-1);
    called.push({ goal_minute: e.display, goal_team: e.team, scorer: e.player_name, round: roundOfIndex(e.index), warned_at: w?.clock || '', warning: w?.card.headline || '', flagged: w?.risk?.[0]?.player || '', seconds_before: w ? e.t - w.t : 0 });
  }
  return buildRounds(control, goals, warnings, called, { source: 'local' });
}

function buildRounds(control, goals, warnings, called, meta) {
  const out = [];
  for (let r = 0; r < 18; r++) {
    const h = control.find((x) => Number(x.round) === r && x.team === 'home');
    const a = control.find((x) => Number(x.round) === r && x.team === 'away');
    if (!h || !a) continue;
    const winner = Number(h.duels_won) !== Number(a.duels_won) ? (Number(h.duels_won) > Number(a.duels_won) ? 'home' : 'away') : Number(h.possession) >= 50 ? 'home' : 'away';
    const w = warnings.filter((x) => Number(x.round) === r);
    out.push({
      round: r, label: roundLabel(r), start_t: ROUND_START_T[r], winner,
      fulham_possession: Number(h.possession), fulham_duels_won: Number(h.duels_won), thames_duels_won: Number(a.duels_won),
      goals: goals.filter((x) => Number(x.round) === r).flatMap((x) => x.goals.map((g) => ({ team: x.team, minute: g }))),
      warning: w.length ? (w.some((x) => Number(x.danger)) ? 'danger' : 'warning') : null,
    });
  }
  // a Thames goal is "called" if the machine warned within the 15 minutes before it
  const calls = called
    .filter((c) => c.goal_team === 'away' && c.warned_at && Number(c.seconds_before) > 0 && Number(c.seconds_before) <= 15 * 60)
    .map((c) => ({ round: Number(c.round), goal_minute: c.goal_minute, scorer: c.scorer, warned_at: c.warned_at, warning: c.warning, flagged: c.flagged, minutes_before: Math.round(Number(c.seconds_before) / 60) }));
  return { rounds: out, called_it: calls, ...meta };
}

module.exports = { enabled, init, onEvents, onMinutes, onMoment, resync, riskInputs, rounds, roundsLocal, select, query, insert, enqueue };
