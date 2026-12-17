// Query layer over data/match.json. Every function takes `t` (match seconds elapsed)
// and only sees what has happened up to t, so an LLM can't peek at the future.
const data = require('../data/match.json');

const { meta, players, events, minutes } = data;
const TOTAL_SECONDS = meta.total_minutes * 60;
const byId = Object.fromEntries(players.map((p) => [p.id, p]));
const MAX_SUBS = 5;

const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const r2 = (x) => Math.round(x * 100) / 100;

function teamKey(x) {
  if (!x) return null;
  const s = String(x).toLowerCase();
  if (s === 'home' || s.includes('fulham') || s === 'ful') return 'home';
  if (s === 'away' || s.includes('thames') || s === 'tha') return 'away';
  if (s === 'both' || s === 'all') return null;
  return null;
}
function findPlayer(q) {
  if (!q) return null;
  const s = String(q).toLowerCase().replace(/^#/, '');
  return players.find((p) => p.id.toLowerCase() === s)
    || players.find((p) => p.name.toLowerCase() === s)
    || players.find((p) => p.name.toLowerCase().split(' ').some((part) => part === s))
    || players.find((p) => p.name.toLowerCase().includes(s))
    || null;
}

const clampT = (t) => Math.max(0, Math.min(TOTAL_SECONDS, Number(t) || 0));
const completedMinutes = (t) => minutes.slice(0, Math.floor(clampT(t) / 60));
const eventsUntil = (t) => events.filter((e) => e.t <= clampT(t));

function scoreAt(t) {
  const s = { home: 0, away: 0 };
  for (const e of eventsUntil(t)) if (e.type === 'goal') s[e.team]++;
  return s;
}
function statusAt(t) {
  t = clampT(t);
  if (t === 0) return 'pre_match';
  if (t >= TOTAL_SECONDS) return 'full_time';
  return Math.floor(t / 60) < meta.first_half_minutes ? 'first_half' : 'second_half';
}
function clockAt(t) {
  t = clampT(t);
  if (t === 0) return "0'";
  const i = Math.min(minutes.length - 1, Math.floor(t / 60));
  return minutes[i].display;
}

// minute window: { from_minute, to_minute } in football minutes, or { last_minutes }
function windowMinutes(t, opts = {}) {
  let ms = completedMinutes(t);
  if (opts.last_minutes) ms = ms.slice(-Number(opts.last_minutes));
  if (opts.from_minute != null) ms = ms.filter((m) => m.minute >= Number(opts.from_minute));
  if (opts.to_minute != null) ms = ms.filter((m) => m.minute <= Number(opts.to_minute));
  return ms;
}
function describeWindow(ms) {
  if (!ms.length) return 'no completed minutes yet';
  return `${ms[0].display} to ${ms[ms.length - 1].display} (${ms.length} minutes)`;
}

function lineupAt(t) {
  const on = { home: new Set(), away: new Set() };
  players.filter((p) => p.starter).forEach((p) => on[p.team].add(p.id));
  const formation = { home: meta.home.formation, away: meta.away.formation };
  const subsUsed = { home: 0, away: 0 };
  const subbedOff = new Set();
  const yellows = {};
  for (const e of eventsUntil(t)) {
    if (e.type === 'substitution') { on[e.team].delete(e.secondary); on[e.team].add(e.player); subsUsed[e.team]++; subbedOff.add(e.secondary); }
    if (e.type === 'tactic' && e.formation) formation[e.team] = e.formation;
    if (e.type === 'yellow_card') yellows[e.player] = (yellows[e.player] || 0) + 1;
  }
  return { on, formation, subsUsed, subbedOff, yellows };
}

function staminaAt(t, id) {
  const ms = completedMinutes(t);
  for (let k = ms.length - 1; k >= 0; k--) if (ms[k].players[id]) return ms[k].players[id].stamina;
  return 100;
}
function fatigueFlag(st) {
  if (st >= 70) return 'fresh';
  if (st >= 55) return 'tiring';
  return 'exhausted';
}

// ---------------- public queries ----------------

function getMatchSummary(t) {
  const lu = lineupAt(t);
  const evs = eventsUntil(t);
  const key = (types) => evs.filter((e) => types.includes(e.type)).map((e) => ({ minute: e.display, team: meta[e.team]?.name, type: e.type, player: e.player_name, other: e.secondary_name }));
  return {
    venue: meta.venue,
    clock: clockAt(t),
    status: statusAt(t),
    home: meta.home.name,
    away: meta.away.name,
    score: scoreAt(t),
    formations: { [meta.home.name]: lu.formation.home, [meta.away.name]: lu.formation.away },
    goals: key(['goal']),
    cards: key(['yellow_card', 'red_card']),
    substitutions: key(['substitution']),
    tactical_changes: evs.filter((e) => e.type === 'tactic').map((e) => ({ minute: e.display, team: meta[e.team].name, text: e.text })),
  };
}

function getTeamStats(t, opts = {}) {
  const ms = windowMinutes(t, opts);
  const idx = new Set(ms.map((m) => m.i));
  const evs = eventsUntil(t).filter((e) => idx.has(e.index));
  const out = { window: describeWindow(ms) };
  for (const team of ['home', 'away']) {
    const sum = (f) => ms.reduce((s, m) => s + m.team[team][f], 0);
    const mine = evs.filter((e) => e.team === team);
    const shots = mine.filter((e) => e.type === 'shot' || e.type === 'goal');
    out[meta[team].name] = {
      possession_pct: ms.length ? Math.round((sum('possession') / ms.length) * 1000) / 10 : null,
      passes: sum('passes'),
      pass_accuracy_pct: pct(sum('passes_completed'), sum('passes')),
      midfield_duels_won: sum('mid_duels_won'),
      midfield_duels_lost: sum('mid_duels_lost'),
      midfield_duel_win_pct: pct(sum('mid_duels_won'), sum('mid_duels_won') + sum('mid_duels_lost')),
      goals: mine.filter((e) => e.type === 'goal').length,
      shots: shots.length,
      shots_on_target: shots.filter((e) => e.type === 'goal' || e.outcome === 'saved').length,
      xg: r2(shots.reduce((s, e) => s + (e.xg || 0), 0)),
      turnovers_in_midfield: mine.filter((e) => e.type === 'turnover').length,
      fouls: mine.filter((e) => e.type === 'foul' || e.type === 'yellow_card').length,
      corners: mine.filter((e) => e.type === 'corner').length,
    };
  }
  if (ms.length) {
    const avg = (k) => Math.round((ms.reduce((s, m) => s + m.territory[k], 0) / ms.length) * 1000) / 10;
    out.territory_pct_from_fulham_perspective = { own_third: avg('def'), middle_third: avg('mid'), final_third: avg('att') };
  }
  return out;
}

function getPlayerStats(t, opts = {}) {
  const ms = windowMinutes(t, opts);
  const lu = lineupAt(t);
  const team = teamKey(opts.team);
  let list = players;
  if (opts.player) { const p = findPlayer(opts.player); list = p ? [p] : []; }
  else if (team) list = list.filter((p) => p.team === team);
  const rows = list.map((p) => {
    const played = ms.filter((m) => m.players[p.id]);
    const sum = (f) => played.reduce((s, m) => s + m.players[p.id][f], 0);
    const st = staminaAt(t, p.id);
    const status = lu.on[p.team].has(p.id) ? 'on_pitch' : lu.subbedOff.has(p.id) ? 'subbed_off' : 'bench';
    return {
      id: p.id, name: p.name, number: p.number, team: meta[p.team].name, position: p.pos, profile: p.profile, status,
      stamina: st, fatigue: fatigueFlag(st), yellow_cards: lu.yellows[p.id] || 0,
      minutes_in_window: played.length,
      distance_km: r2(sum('distance_km')), sprints: sum('sprints'),
      passes: sum('passes'), pass_accuracy_pct: pct(sum('passes_completed'), sum('passes')),
      duels_won: sum('duels_won'), duels_lost: sum('duels_lost'), tackles: sum('tackles'),
    };
  });
  const filtered = opts.player || opts.include_bench ? rows : rows.filter((x) => x.status !== 'bench');
  const sortBy = opts.sort_by || 'stamina';
  filtered.sort((a, b) => (sortBy === 'stamina' ? a.stamina - b.stamina : (b[sortBy] ?? 0) - (a[sortBy] ?? 0)));
  return { window: describeWindow(ms), players: filtered };
}

function getEvents(t, opts = {}) {
  let evs = eventsUntil(t);
  if (opts.types?.length) evs = evs.filter((e) => opts.types.includes(e.type));
  const team = teamKey(opts.team);
  if (team) evs = evs.filter((e) => e.team === team);
  if (opts.player) { const p = findPlayer(opts.player); evs = p ? evs.filter((e) => e.player === p.id || e.secondary === p.id) : []; }
  if (opts.last_minutes) { const cutoff = clampT(t) - Number(opts.last_minutes) * 60; evs = evs.filter((e) => e.t > cutoff); }
  const limit = Number(opts.limit) || 30;
  return evs.slice(-limit).map((e) => ({
    minute: e.display, type: e.type, team: e.team ? meta[e.team].name : undefined,
    player: e.player_name, other_player: e.secondary_name, outcome: e.outcome, xg: e.xg, text: e.text, announcement: e.announcement,
  }));
}

function getMomentum(t, opts = {}) {
  const size = Number(opts.bucket_minutes) || 5;
  const buckets = new Map();
  for (const m of completedMinutes(t)) {
    const start = m.half === 1 ? Math.floor((m.minute - 1) / size) * size : 45 + Math.floor((m.minute - 46) / size) * size;
    const key = `${m.half}-${start}`;
    if (!buckets.has(key)) buckets.set(key, { label: `${start}-${Math.min(start + size, m.half === 1 ? 45 : 90)}${m.added ? '+' : ''}`, half: m.half, ms: [] });
    const b = buckets.get(key);
    b.ms.push(m);
    if (m.added) b.label = `${start}-${m.half === 1 ? 45 : 90}+`;
  }
  const evs = eventsUntil(t);
  return [...buckets.values()].map((b) => {
    const idx = new Set(b.ms.map((m) => m.i));
    const be = evs.filter((e) => idx.has(e.index));
    const xg = (team) => r2(be.filter((e) => e.team === team && (e.type === 'shot' || e.type === 'goal')).reduce((s, e) => s + (e.xg || 0), 0));
    const won = b.ms.reduce((s, m) => s + m.team.home.mid_duels_won, 0);
    const lost = b.ms.reduce((s, m) => s + m.team.home.mid_duels_lost, 0);
    return {
      minutes: b.label,
      fulham_possession_pct: Math.round((b.ms.reduce((s, m) => s + m.team.home.possession, 0) / b.ms.length) * 1000) / 10,
      fulham_midfield_duel_win_pct: pct(won, won + lost),
      fulham_xg: xg('home'), thames_xg: xg('away'),
      goals: be.filter((e) => e.type === 'goal').map((e) => `${e.display} ${meta[e.team].short}`),
    };
  });
}

function getLineups(t) {
  const lu = lineupAt(t);
  const out = {};
  for (const team of ['home', 'away']) {
    const row = (p) => ({ id: p.id, number: p.number, name: p.name, position: p.pos, profile: p.profile, stamina: staminaAt(t, p.id), fatigue: fatigueFlag(staminaAt(t, p.id)), yellow_cards: lu.yellows[p.id] || 0 });
    const mine = players.filter((p) => p.team === team);
    out[meta[team].name] = {
      formation: lu.formation[team],
      on_pitch: mine.filter((p) => lu.on[team].has(p.id)).map(row),
      available_substitutes: mine.filter((p) => !lu.on[team].has(p.id) && !lu.subbedOff.has(p.id)).map(row),
      subbed_off: mine.filter((p) => lu.subbedOff.has(p.id)).map((p) => p.name),
      substitutions_used: lu.subsUsed[team],
      substitutions_remaining: MAX_SUBS - lu.subsUsed[team],
    };
  }
  return out;
}

// Central-midfield battle: how many each side commits to the middle, and how much energy they have left.
// 4-2-3-1 = 2 (DM + CM), 4-3-3 = 3 (Fulham's AM drops in), 4-4-2 diamond = 4.
function getMidfield(t) {
  const lu = lineupAt(t);
  const out = {};
  for (const team of ['home', 'away']) {
    const f = lu.formation[team];
    const ps = players.filter((p) => lu.on[team].has(p.id) && (p.pos === 'DM' || p.pos === 'CM' || (p.pos === 'AM' && f === '4-3-3')));
    const st = ps.map((p) => staminaAt(t, p.id));
    out[team] = {
      team: meta[team].name, formation: f, count: ps.length,
      energy: Math.round(st.reduce((s, x) => s + x, 0)), avg_stamina: ps.length ? Math.round(st.reduce((s, x) => s + x, 0) / ps.length) : 0,
      players: ps.map((p, k) => ({ name: p.name, stamina: Math.round(st[k]) })),
    };
  }
  const diff = out.away.count - out.home.count;
  out.overload = diff >= 2 ? 'away' : diff <= -2 ? 'home' : null;
  return out;
}

// ---------------- tool specs (JSON Schema; works for Claude and Mistral) ----------------
const windowProps = {
  from_minute: { type: 'integer', description: 'Start of window, football minute (e.g. 46). Optional.' },
  to_minute: { type: 'integer', description: 'End of window, football minute (e.g. 75). Optional.' },
  last_minutes: { type: 'integer', description: 'Only the most recent N minutes. Optional.' },
};
const toolSpecs = [
  { name: 'get_match_summary', description: 'Current clock, score, goals, cards, substitutions, formations and tactical changes so far.', input_schema: { type: 'object', properties: {} } },
  { name: 'get_team_stats', description: 'Team stats for both teams over a time window: possession, pass accuracy, midfield duels, shots, xG, midfield turnovers, fouls, territory. Compare windows (e.g. first half vs last 15 minutes) to explain shifts.', input_schema: { type: 'object', properties: { ...windowProps } } },
  { name: 'get_player_stats', description: 'Per-player stats over a window: stamina (0-100, live), fatigue flag, yellow cards, distance, sprints, passes and accuracy, duels won/lost, tackles. Sorted by lowest stamina by default.', input_schema: { type: 'object', properties: { team: { type: 'string', enum: ['home', 'away', 'both'], description: 'home = Fulham, away = Thames Athletic' }, player: { type: 'string', description: 'Player name, surname or id' }, include_bench: { type: 'boolean' }, sort_by: { type: 'string', enum: ['stamina', 'distance_km', 'sprints', 'passes', 'duels_lost', 'duels_won', 'tackles'] }, ...windowProps } } },
  { name: 'get_events', description: 'Match events (commentary lines and stadium announcements) so far, oldest first. Filter by type, team, player or recent minutes.', input_schema: { type: 'object', properties: { types: { type: 'array', items: { type: 'string', enum: ['kickoff', 'goal', 'shot', 'corner', 'foul', 'offside', 'tackle', 'turnover', 'yellow_card', 'substitution', 'tactic', 'added_time', 'half_time', 'full_time', 'stadium'] } }, team: { type: 'string', enum: ['home', 'away'] }, player: { type: 'string' }, last_minutes: { type: 'integer' }, limit: { type: 'integer', description: 'Max events, default 30' } } } },
  { name: 'get_momentum', description: 'Match split into time buckets (default 5 minutes): Fulham possession, Fulham midfield duel win %, xG for each side, goals. Use to find when the game turned.', input_schema: { type: 'object', properties: { bucket_minutes: { type: 'integer' } } } },
  { name: 'get_lineups', description: 'Who is on the pitch now with live stamina and cards, available substitutes with profiles, substitutions remaining, current formation for both teams.', input_schema: { type: 'object', properties: {} } },
];
const impl = {
  get_match_summary: (t) => getMatchSummary(t),
  get_team_stats: (t, i) => getTeamStats(t, i),
  get_player_stats: (t, i) => getPlayerStats(t, i),
  get_events: (t, i) => getEvents(t, i),
  get_momentum: (t, i) => getMomentum(t, i),
  get_lineups: (t) => getLineups(t),
};
function runTool(name, input, t) {
  if (!impl[name]) return { error: `unknown tool ${name}` };
  return impl[name](t, input || {});
}
// Claude: tools: toolSpecs  |  Mistral: tools: mistralTools()
const mistralTools = () => toolSpecs.map((s) => ({ type: 'function', function: { name: s.name, description: s.description, parameters: s.input_schema } }));

module.exports = {
  data, meta, players, TOTAL_SECONDS,
  clockAt, statusAt, scoreAt, eventsUntil,
  getMatchSummary, getTeamStats, getPlayerStats, getEvents, getMomentum, getLineups, getMidfield,
  toolSpecs, mistralTools, runTool,
};
