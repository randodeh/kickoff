// Zero-dependency server: replays the match live over Server-Sent Events,
// streams it into ClickHouse, and generates "moments" with models on Modal.
// Run: node server.js   ->  http://localhost:3000
try { process.loadEnvFile(); } catch {} // reads .env if present (Node 20.12+)
const http = require('http');
const fs = require('fs');
const path = require('path');
const m = require('./lib/match');
const ch = require('./lib/clickhouse');
const moments = require('./lib/moments');
const engine = require('./lib/engine');
const fans = require('./lib/fans');

const PORT = Number(process.env.PORT || 3000);

// ---------- replay clock ----------
const replay = { t: 0, running: false, speed: Number(process.env.SPEED || 20) }; // speed = match seconds per real second
const TICK_MS = 250;
const clients = new Set();

function send(res, type, payload) { res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`); }
function broadcast(type, payload) { for (const c of clients) send(c, type, payload); }

// ---------- engine room: forward every Modal / ClickHouse step to the page ----------
let chRows = 0;
engine.on('ingest', (n) => { chRows += n; });
engine.on('ingest-reset', () => { chRows = 0; });
engine.on('engine', (e) => broadcast('engine', e));
fans.setBroadcast(broadcast);

// ---------- the crowd game: predictions open on warnings, the sub poll opens when Fulham tire ----------
let pollBusy = false;
async function maybeOpenPoll() {
  if (pollBusy || fans.hasPoll() || replay.t < 69 * 60 || replay.t >= 79 * 60) return;
  const sc = moments.scenarios(replay.t);
  if (sc.length < 2) return;
  pollBusy = true;
  const myEpoch = epoch;
  try {
    if (!fans.openPoll(replay.t, sc)) return;
    const r = await moments.whatIf(replay.t); // the machine's answer, from Modal Sandboxes
    if (myEpoch === epoch) { fans.setMachine(r); broadcast('whatif', r); }
  } catch (e) { console.error('[poll]', e.message); }
  finally { pollBusy = false; }
}
// the brief, in one glance: fatigue, injury risk and tactics from the latest Modal moment
function insight() {
  const mo = momentLog.at(-1);
  const tired = m.getPlayerStats(replay.t, { team: 'home' }).players.filter((p) => p.status === 'on_pitch' && p.position !== 'GK').sort((a, b) => a.stamina - b.stamina)[0];
  const risk = (mo?.risk || []).find((r) => r.team === 'Fulham');
  const mid = m.getMidfield(replay.t);
  return {
    clock: mo?.clock || null, headline: mo?.card?.headline || null, alert: mo?.card?.alert || 'none',
    why: mo ? { fatigue: mo.card.fatigue, injury_risk: mo.card.injury_risk, tactics: mo.card.tactics, next: mo.card.watch_for } : null,
    tired: tired ? { name: tired.name, id: tired.id, stamina: Math.round(tired.stamina), fatigue: tired.fatigue } : null,
    risk: risk ? { name: risk.player, level: risk.level, score: risk.risk } : null,
    midfield: { home: mid.home.count, away: mid.away.count, overload: mid.overload },
    on_modal: mo ? mo.sources?.llm === 'modal' : null,
  };
}
// every player: energy, injury risk (from the latest Modal risk run) and match stats
function playersPayload() {
  const mo = momentLog.at(-1);
  const riskBy = Object.fromEntries((mo?.risk || []).map((r) => [r.player, r]));
  const upto = Math.min(m.data.minutes.length, Math.max(1, Math.floor(replay.t / 60)));
  const players = ['home', 'away'].flatMap((team) => m.getPlayerStats(replay.t, { team }).players.map((p) => {
    const r = riskBy[p.name];
    const energy = [];
    for (let i = 0; i < upto; i += 3) { const v = m.data.minutes[i].players[p.id]?.stamina; if (v != null) energy.push(Math.round(v)); }
    return {
      id: p.id, name: p.name, number: p.number, team, position: p.position, profile: p.profile, status: p.status,
      stamina: Math.round(p.stamina), fatigue: p.fatigue, yellow: p.yellow_cards, distance_km: p.distance_km, sprints: p.sprints,
      passes: p.passes, pass_pct: p.pass_accuracy_pct, duels_won: p.duels_won, duels_lost: p.duels_lost, tackles: p.tackles,
      risk: r ? { score: r.risk, level: r.level, reasons: r.reasons } : null, energy,
    };
  }));
  return { clock: m.clockAt(replay.t), risk_clock: mo?.clock || null, risk_source: mo?.sources?.risk_model || null, players };
}
// tactics: shapes, the midfield battle, the last 10 minutes, shape changes and the AI's read
function tacticsPayload() {
  const mid = m.getMidfield(replay.t);
  const l10 = m.getTeamStats(replay.t, { last_minutes: 10 });
  const pick = (x) => x && { possession: x.possession_pct, duels_won: x.midfield_duels_won, duels_lost: x.midfield_duels_lost, duel_pct: x.midfield_duel_win_pct, shots: x.shots, xg: x.xg };
  const onPitch = (team) => m.getPlayerStats(replay.t, { team }).players.filter((p) => p.status === 'on_pitch').map((p) => ({ id: p.id, name: p.name, number: p.number, position: p.position, stamina: Math.round(p.stamina) }));
  const mo = momentLog.at(-1);
  return {
    clock: m.clockAt(replay.t), window: l10.window,
    home: { formation: mid.home.formation, mid: mid.home.count, players: onPitch('home'), last10: pick(l10.Fulham) },
    away: { formation: mid.away.formation, mid: mid.away.count, players: onPitch('away'), last10: pick(l10['Thames Athletic']) },
    overload: mid.overload,
    changes: m.eventsUntil(replay.t).filter((e) => e.type === 'tactic').map((e) => ({ display: e.display, team: e.team, text: e.text })),
    ai: mo?.card?.tactics || null, ai_clock: mo?.clock || null,
  };
}
const FEED_TYPES = new Set(['goal', 'substitution', 'yellow_card', 'tactic', 'half_time', 'full_time', 'kick_off']);
function feedPayload() {
  return m.eventsUntil(replay.t).filter((e) => FEED_TYPES.has(e.type) || (e.type === 'turnover' && e.team === 'home' && e.secondary))
    .slice(-8).reverse().map((e) => ({ t: e.t, display: e.display, type: e.type, team: e.team, player: e.player_name, other: e.secondary_name, text: e.text, score: e.score }));
}
let crowdBusy = false, lastCrowd = null, lastCrowdAt = 0, phonesAt = 0;
async function refreshCrowd() {
  if (crowdBusy) return;
  crowdBusy = true;
  try {
    const mo = momentLog.at(-1);
    const goal = m.data.events.filter((e) => e.type === 'goal' && e.t <= replay.t).at(-1);
    lastCrowd = {
      ...(await fans.crowd()), clock: m.clockAt(replay.t), score: m.scoreAt(replay.t), status: m.statusAt(replay.t), running: replay.running,
      alert: mo && ['warning', 'danger'].includes(mo.card?.alert) ? { t: mo.t, clock: mo.clock, level: mo.card.alert, headline: mo.card.headline } : null,
      insight: insight(), feed: feedPayload(),
      goal: goal ? { t: goal.t, team: goal.team, display: goal.display, player: goal.player_name } : null,
    };
    lastCrowdAt = Date.now();
    broadcast('crowd', lastCrowd);
  } catch (e) { console.error('[crowd]', e.message); }
  crowdBusy = false;
}
setInterval(() => { if (clients.size || Date.now() - phonesAt < 5000) refreshCrowd(); }, 1000);

function clockPayload() {
  return { ch_rows: chRows, ch_on: ch.enabled(), t: replay.t, clock: m.clockAt(replay.t), status: m.statusAt(replay.t), score: m.scoreAt(replay.t), running: replay.running, speed: replay.speed, total: m.TOTAL_SECONDS };
}
function statsPayload() {
  return {
    match: m.getTeamStats(replay.t),
    last10: m.getTeamStats(replay.t, { last_minutes: 10 }),
    home: m.getPlayerStats(replay.t, { team: 'home' }).players,
    away: m.getPlayerStats(replay.t, { team: 'away' }).players,
    momentum: m.getMomentum(replay.t),
    midfield: m.getMidfield(replay.t),
    now: (() => { const rec = m.data.minutes[Math.max(0, Math.min(m.data.minutes.length - 1, Math.floor(replay.t / 60) - 1))]; return { territory: rec.territory, fulham_possession: rec.team.home.possession }; })(),
  };
}

// ---------- moments: generated on key events and every few match minutes ----------
const MOMENT_EVERY_MIN = Number(process.env.MOMENT_EVERY_MIN || 8);
const KEY_TYPES = new Set(['goal', 'substitution', 'tactic', 'yellow_card', 'turnover', 'half_time', 'full_time']);
const momentLog = [];
let epoch = 0; // bumps on seek/reset so stale results are dropped
let busy = false, pending = null, lastMomentT = -Infinity;

function triggerMoment(trigger) {
  pending = trigger; // keep only the latest trigger while busy
  if (!busy) runMoment();
}
async function runMoment() {
  if (!pending) return;
  busy = true;
  const trigger = pending; pending = null;
  const myEpoch = epoch, t = replay.t;
  lastMomentT = t;
  broadcast('thinking', { clock: m.clockAt(t), trigger });
  try {
    const mo = await moments.generateMoment(t, trigger);
    if (myEpoch === epoch) {
      momentLog.push(mo); broadcast('moment', mo); ch.onMoment(mo); pushRounds();
      if (['warning', 'danger'].includes(mo.card?.alert)) fans.openPrediction(replay.t, mo.card.headline);
    }
  } catch (e) { console.error('[moment]', e); }
  busy = false;
  if (pending) runMoment();
}

// ---------- round history strip (from ClickHouse materialized views, local fallback) ----------
let roundsBusy = false, roundsAgain = false, lastRounds = null;
async function pushRounds() {
  if (roundsBusy) { roundsAgain = true; return; }
  roundsBusy = true;
  const myEpoch = epoch;
  try {
    let r = null;
    if (ch.enabled()) {
      engine.emit('engine', { svc: 'clickhouse', state: 'busy', detail: 'round history from materialized views' });
      try { r = await ch.rounds(); engine.emit('engine', { svc: 'clickhouse', state: 'done', ms: r.ms, detail: 'round history · materialized views' }); }
      catch (e) { console.error('[clickhouse rounds]', e.message); engine.emit('engine', { svc: 'clickhouse', state: 'error' }); }
    }
    r ??= ch.roundsLocal(replay.t, momentLog);
    if (myEpoch === epoch) { lastRounds = r; broadcast('rounds', r); }
  } finally {
    roundsBusy = false;
    if (roundsAgain) { roundsAgain = false; pushRounds(); }
  }
}

function syncPayload() { return { clock: clockPayload(), events: m.eventsUntil(replay.t), stats: statsPayload(), meta: m.meta, moments: momentLog }; }

function jumped() {
  epoch++; momentLog.length = 0; pending = null; lastMomentT = replay.t; lastRounds = null;
  ch.resync(replay.t);
  fans.reset();
  broadcast('sync', syncPayload());
  pushRounds();
  if (replay.t > 0) triggerMoment(`Fan joined the live feed at ${m.clockAt(replay.t)}`);
}

setInterval(() => {
  if (!replay.running) return;
  const from = replay.t;
  replay.t = Math.min(m.TOTAL_SECONDS, replay.t + (replay.speed * TICK_MS) / 1000);
  if (replay.t >= m.TOTAL_SECONDS) replay.running = false;
  const fresh = m.data.events.filter((e) => e.t > from && e.t <= replay.t);
  for (const e of fresh) broadcast('event', e);
  ch.onEvents(fresh);
  fans.tick(replay.t, fresh);
  maybeOpenPoll();
  broadcast('clock', clockPayload());
  const fromMin = Math.floor(from / 60), toMin = Math.floor(replay.t / 60);
  if (fromMin !== toMin) { broadcast('stats', statsPayload()); ch.onMinutes(fromMin, toMin); pushRounds(); }

  const key = fresh.filter((e) => KEY_TYPES.has(e.type));
  if (key.length) triggerMoment(key.map((e) => `${e.display} ${e.text}`).join(' | '));
  else if (replay.t - lastMomentT >= MOMENT_EVERY_MIN * 60) triggerMoment(`Regular check-in at ${m.clockAt(replay.t)}`);
}, TICK_MS);

setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 15000);

// ---------- http ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf' };
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  if (p === '/api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    clients.add(res);
    send(res, 'sync', syncPayload());
    if (lastRounds) send(res, 'rounds', lastRounds);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (p === '/api/state') return json(res, 200, { ...syncPayload(), rounds: lastRounds });

  if (p === '/api/control' && req.method === 'POST') {
    const { action, value } = await readBody(req);
    if (action === 'play') { if (replay.t >= m.TOTAL_SECONDS) { replay.t = 0; jumped(); } replay.running = true; }
    else if (action === 'pause') replay.running = false;
    else if (action === 'reset') { replay.t = 0; replay.running = false; jumped(); fans.wipe().catch((e) => console.error('[fans wipe]', e.message)); }
    else if (action === 'seek') { replay.t = Math.max(0, Math.min(m.TOTAL_SECONDS, Number(value) || 0)); jumped(); } // value in match seconds
    else if (action === 'speed') replay.speed = Math.max(1, Math.min(600, Number(value) || 20));
    else return json(res, 400, { error: 'unknown action' });
    broadcast('clock', clockPayload());
    return json(res, 200, clockPayload());
  }

  // Tool playground: GET /api/tools, POST /api/tool {name, input}
  if (p === '/api/tools') return json(res, 200, m.toolSpecs);
  if (p === '/api/tool' && req.method === 'POST') {
    const { name, input } = await readBody(req);
    return json(res, 200, { clock: m.clockAt(replay.t), result: m.runTool(name, input, replay.t) });
  }

  if (p === '/api/ask' && req.method === 'POST') {
    const { question } = await readBody(req);
    try { return json(res, 200, { clock: m.clockAt(replay.t), ...(await moments.ask(replay.t, question)) }); }
    catch (e) { return json(res, 503, { answer: null, error: `Model unavailable: ${e.message}` }); }
  }
  if (p === '/api/whatif' && req.method === 'POST') {
    try { return json(res, 200, await moments.whatIf(replay.t)); }
    catch (e) { return json(res, 500, { error: e.message }); }
  }
  // ---- the crowd (phones) ----
  if (p === '/play') return serveStatic(res, 'play.html');
  if (p === '/screen') return serveStatic(res, 'index.html'); // stadium big-screen mode
  if (p === '/stadium') return serveStatic(res, 'stadium.html'); // the stadium big screen: live reactions
  if (p === '/big') return serveStatic(res, 'index.html'); // full big-screen layout with controls
  if (p === '/api/fan/join' && req.method === 'POST') { const b = await readBody(req); return json(res, 200, fans.join(b.name, replay.t)); }
  if (p === '/api/fan/react' && req.method === 'POST') { const b = await readBody(req); return json(res, 200, fans.react(b.fan, b.emoji, replay.t)); }
  if (p === '/api/fan/predict' && req.method === 'POST') { const b = await readBody(req); return json(res, 200, fans.predict(b.fan, b.id, b.choice, replay.t)); }
  if (p === '/api/fan/vote' && req.method === 'POST') { const b = await readBody(req); return json(res, 200, fans.vote(b.fan, b.id, b.key, replay.t)); }
  if (p === '/api/fan/me') return json(res, 200, fans.me(url.searchParams.get('fan')) || { error: 'unknown fan' });
  if (p === '/api/players') return json(res, 200, playersPayload());
  if (p === '/api/tactics') return json(res, 200, tacticsPayload());
  if (p === '/api/crowd') { // phones poll this; served from the 1-second snapshot
    phonesAt = Date.now();
    if (!lastCrowd || Date.now() - lastCrowdAt > 3000) await refreshCrowd();
    return json(res, 200, { ...lastCrowd, me: fans.me(url.searchParams.get('fan')) });
  }
  if (p === '/api/stand' && req.method === 'POST') { try { return json(res, 200, await fans.fillStand(replay.t)); } catch (e) { return json(res, 500, { error: e.message }); } }

  if (p === '/api/moment' && req.method === 'POST') { triggerMoment(`Fan asked for an update at ${m.clockAt(replay.t)}`); return json(res, 202, { ok: true }); }

  serveStatic(res, p === '/' ? 'play.html' : p); // the phone app is the main view everywhere
});

function serveStatic(res, rel) {
  const root = path.join(__dirname, 'public');
  const file = path.join(root, decodeURIComponent(rel));
  if (!file.startsWith(root)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

server.listen(PORT, () => {
  console.log(`Moment Machine on http://localhost:${PORT}  (speed ${replay.speed}x)`);
  console.log(`  LLM:        ${process.env.MODAL_LLM_URL ? 'Modal' : 'not set (data-only cards)'}`);
  console.log(`  Risk model: ${process.env.MODAL_RISK_URL ? 'Modal' : 'local fallback'}`);
  console.log(`  What-if:    ${process.env.MODAL_WHATIF_URL ? 'Modal Sandboxes' : 'local fallback'}`);
  console.log(`  ClickHouse: ${ch.enabled() ? 'on' : 'off'}   Langfuse: ${require('./lib/langfuse').enabled() ? 'on' : 'off'}`);
  if (ch.enabled()) { ch.resync(0); fans.wipe().catch((e) => console.error('[fans wipe]', e.message)); }
  console.log(`  Fans play at: http://localhost:${PORT}/play`);
});
