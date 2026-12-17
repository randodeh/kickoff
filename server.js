// Zero-dependency server: replays the match live over Server-Sent Events.
// Run: node server.js   ->  http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');
const m = require('./lib/match');

const PORT = Number(process.env.PORT || 3000);

// ---------- replay clock ----------
const replay = { t: 0, running: false, speed: Number(process.env.SPEED || 20) }; // speed = match seconds per real second
const TICK_MS = 250;
const clients = new Set();

function send(res, type, payload) { res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`); }
function broadcast(type, payload) { for (const c of clients) send(c, type, payload); }

function clockPayload() {
  return { t: replay.t, clock: m.clockAt(replay.t), status: m.statusAt(replay.t), score: m.scoreAt(replay.t), running: replay.running, speed: replay.speed, total: m.TOTAL_SECONDS };
}
function statsPayload() {
  return {
    match: m.getTeamStats(replay.t),
    last10: m.getTeamStats(replay.t, { last_minutes: 10 }),
    home: m.getPlayerStats(replay.t, { team: 'home' }).players,
    away: m.getPlayerStats(replay.t, { team: 'away' }).players,
    momentum: m.getMomentum(replay.t),
  };
}
function syncPayload() { return { clock: clockPayload(), events: m.eventsUntil(replay.t), stats: statsPayload(), meta: m.meta }; }

setInterval(() => {
  if (!replay.running) return;
  const from = replay.t;
  replay.t = Math.min(m.TOTAL_SECONDS, replay.t + (replay.speed * TICK_MS) / 1000);
  if (replay.t >= m.TOTAL_SECONDS) replay.running = false;
  for (const e of m.data.events) if (e.t > from && e.t <= replay.t) broadcast('event', e);
  broadcast('clock', clockPayload());
  if (Math.floor(from / 60) !== Math.floor(replay.t / 60)) broadcast('stats', statsPayload());
}, TICK_MS);

setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 15000);

// ---------- http ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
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
    req.on('close', () => clients.delete(res));
    return;
  }
  if (p === '/api/state') return json(res, 200, syncPayload());

  if (p === '/api/control' && req.method === 'POST') {
    const { action, value } = await readBody(req);
    if (action === 'play') { if (replay.t >= m.TOTAL_SECONDS) replay.t = 0; replay.running = true; }
    else if (action === 'pause') replay.running = false;
    else if (action === 'reset') { replay.t = 0; replay.running = false; }
    else if (action === 'seek') replay.t = Math.max(0, Math.min(m.TOTAL_SECONDS, Number(value) || 0)); // value in match seconds
    else if (action === 'speed') replay.speed = Math.max(1, Math.min(600, Number(value) || 20));
    else return json(res, 400, { error: 'unknown action' });
    if (action === 'seek' || action === 'reset') broadcast('sync', syncPayload());
    else broadcast('clock', clockPayload());
    return json(res, 200, clockPayload());
  }

  // Tool playground: GET /api/tools, POST /api/tool {name, input}
  if (p === '/api/tools') return json(res, 200, m.toolSpecs);
  if (p === '/api/tool' && req.method === 'POST') {
    const { name, input } = await readBody(req);
    return json(res, 200, { clock: m.clockAt(replay.t), result: m.runTool(name, input, replay.t) });
  }

  // ---- THE PART YOU BUILD ON THE DAY ----
  // POST /api/ask {question} -> send question + m.toolSpecs (Claude) or m.mistralTools() (Mistral)
  // to the model, run each tool call with m.runTool(name, input, replay.t), loop until it answers.
  if (p === '/api/ask' && req.method === 'POST') {
    const { question } = await readBody(req);
    return json(res, 501, { answer: null, error: 'Not wired up yet: connect a model in server.js /api/ask.', question, clock: m.clockAt(replay.t) });
  }

  // static
  const file = path.join(__dirname, 'public', p === '/' ? 'index.html' : p);
  if (!file.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});

server.listen(PORT, () => console.log(`Matchday replay on http://localhost:${PORT}  (speed ${replay.speed}x)`));
