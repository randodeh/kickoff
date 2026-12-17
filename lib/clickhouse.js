// ClickHouse over its HTTP interface (no dependencies). Optional: off unless CLICKHOUSE_URL is set.
// The replay streams events and per-minute player/team load into ClickHouse,
// and the injury-risk inputs are computed with ClickHouse SQL.
const m = require('./match');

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
}
async function select(sql) {
  const { text, ms } = await query(`${sql} FORMAT JSON`);
  return { rows: JSON.parse(text).data, ms };
}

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
];

const byId = Object.fromEntries(m.players.map((p) => [p.id, p]));
const eventRow = (e) => ({
  t: e.t, display: e.display, type: e.type, team: e.team || '', player: e.player_name || '', secondary: e.secondary_name || '',
  outcome: e.outcome || '', xg: e.xg || 0, text: e.text, announcement: e.announcement || '',
});
function minuteRows(i) {
  const rec = m.data.minutes[i];
  const players = Object.entries(rec.players).map(([id, s]) => ({
    i, minute: rec.minute, half: rec.half, player_id: id, player: byId[id].name, team: byId[id].team, position: byId[id].pos, ...s,
  }));
  const teams = ['home', 'away'].map((team) => ({ i, minute: rec.minute, half: rec.half, team, ...rec.team[team] }));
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

function onEvents(events) { if (enabled()) enqueue(async () => { await init(); await insert('match_events', events.map(eventRow)); }); }
function onMinutes(from, to) { // minute indices [from, to)
  if (!enabled() || to <= from) return;
  enqueue(async () => {
    await init();
    const p = [], t = [];
    for (let i = from; i < to; i++) { const r = minuteRows(i); p.push(...r.players); t.push(...r.teams); }
    await insert('player_minutes', p); await insert('team_minutes', t);
  });
}
function resync(t) { // replay jumped: make ClickHouse mirror the match up to t
  if (!enabled()) return;
  enqueue(async () => {
    await init();
    for (const tbl of ['match_events', 'player_minutes', 'team_minutes']) await query(`TRUNCATE TABLE ${tbl}`);
  });
  onEvents(m.eventsUntil(t));
  onMinutes(0, Math.floor(t / 60));
}

// Injury-risk inputs for every player, computed in ClickHouse
async function riskInputs(t) {
  await chain; // make sure the latest minutes are in
  const now = Math.floor(t / 60), cut = Math.max(0, now - 10);
  const { rows, ms } = await select(`
    SELECT player, any(team) AS team, any(position) AS position,
           argMax(stamina, i) AS stamina, count() AS minutes_played,
           sum(distance_km) / count() AS dist_per_min_match,
           sumIf(distance_km, i >= ${cut}) / greatest(countIf(i >= ${cut}), 1) AS dist_per_min_last10,
           toUInt32(sumIf(duels_won + duels_lost, i >= ${cut})) AS duels_last10,
           toUInt32(sumIf(duels_lost, i >= ${cut})) AS duels_lost_last10,
           toUInt32(sumIf(sprints, i >= ${cut})) AS sprints_last10
    FROM player_minutes WHERE i < ${now}
    GROUP BY player`);
  return { rows, ms };
}

module.exports = { enabled, init, onEvents, onMinutes, resync, riskInputs, select };
