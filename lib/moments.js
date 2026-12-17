// The Moment Machine pipeline: live data -> risk model -> LLM explanation, traced in Langfuse.
// Also: /api/ask answers and the "Make the call" what-if simulator.
const m = require('./match');
const ch = require('./clickhouse');
const lf = require('./langfuse');
const engine = require('./engine');
const pulse = (svc, state, extra = {}) => engine.emit('engine', { svc, state, at: Date.now(), ...extra });

const env = (k) => (process.env[k] || '').replace(/\/$/, '');

// ---------------------------------------------------------------- risk
function riskInputsLocal(t) {
  const full = m.getPlayerStats(t, {}).players;
  const l10 = Object.fromEntries(m.getPlayerStats(t, { last_minutes: 10 }).players.map((p) => [p.name, p]));
  return full.map((p) => {
    const r = l10[p.name] || {};
    return {
      player: p.name, team: p.team, position: p.position, stamina: p.stamina, minutes_played: p.minutes_in_window,
      dist_per_min_match: p.minutes_in_window ? p.distance_km / p.minutes_in_window : 0,
      dist_per_min_last10: r.minutes_in_window ? r.distance_km / r.minutes_in_window : 0,
      duels_last10: (r.duels_won || 0) + (r.duels_lost || 0), duels_lost_last10: r.duels_lost || 0, sprints_last10: r.sprints || 0,
    };
  });
}
// same formula as score_player in modal_app.py (fallback when Modal is not configured)
function scoreLocal(p) {
  if (p.position === 'GK') return { ...p, risk: 5, level: 'low', reasons: ['goalkeeper, low running load'] };
  const reasons = [];
  let s = Math.max(0, 75 - p.stamina) * 1.6;
  if (p.stamina < 55) reasons.push(`stamina ${Math.round(p.stamina)}/100`);
  if (p.dist_per_min_match > 0 && p.dist_per_min_last10 > 0) {
    const drop = 1 - p.dist_per_min_last10 / p.dist_per_min_match;
    if (drop > 0.06) { s += drop * 80; reasons.push(`running output down ${Math.round(drop * 100)}% in the last 10 min`); }
  }
  if (p.duels_last10 >= 8) { s += (p.duels_last10 - 6) * 2; reasons.push(`${p.duels_last10} duels in the last 10 min (${p.duels_lost_last10} lost)`); }
  if (p.minutes_played > 70) s += 5;
  s = Math.round(Math.min(100, s));
  return { ...p, risk: s, level: s >= 45 ? 'high' : s >= 25 ? 'medium' : 'low', reasons };
}

async function getRisk(t, tr) {
  const onPitch = new Set(Object.values(m.getLineups(t)).flatMap((x) => x.on_pitch.map((p) => p.name)));
  const inputs = await tr.span('load-data', { source: ch.enabled() ? 'clickhouse' : 'local', t }, async () => {
    if (ch.enabled()) {
      pulse('clickhouse', 'busy', { detail: 'querying player load' });
      try { const q = await ch.riskInputs(t); pulse('clickhouse', 'done', { ms: q.ms, detail: `${q.rows_read} rows read` }); return { source: 'clickhouse', ...q }; }
      catch (e) { console.error('[clickhouse]', e.message); pulse('clickhouse', 'error'); }
    }
    return { source: 'local', rows: riskInputsLocal(t) };
  });
  const players = inputs.rows.filter((p) => onPitch.has(p.player)).map((p) => ({ ...p, stamina: Number(p.stamina) }));
  const scored = await tr.span('injury-risk-model', { players: players.length, on: env('MODAL_RISK_URL') ? 'modal' : 'local' }, async () => {
    if (env('MODAL_RISK_URL')) {
      const t0 = Date.now();
      pulse('risk', 'busy', { detail: `scoring ${players.length} players` });
      try {
        const r = await fetch(env('MODAL_RISK_URL'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ players }), signal: AbortSignal.timeout(30000) });
        if (r.ok) { const out = (await r.json()).players; pulse('risk', 'done', { ms: Date.now() - t0, detail: `${out.filter((p) => p.level === 'high').length} high-risk` }); return { source: 'modal', players: out }; }
      } catch (e) { console.error('[modal risk]', e.message); }
      pulse('risk', 'error');
    }
    return { source: 'local', players: players.map(scoreLocal).sort((a, b) => b.risk - a.risk) };
  });
  return {
    data_source: inputs.source, model_source: scored.source, players: scored.players,
    clickhouse: inputs.source === 'clickhouse' ? { ms: inputs.ms, server_ms: inputs.server_ms, rows_read: inputs.rows_read, sql: inputs.sql } : null,
  };
}

// ---------------------------------------------------------------- LLM
async function llmChat(tr, name, messages, { json = false, max_tokens = 450 } = {}) {
  const url = env('MODAL_LLM_URL');
  if (!url) throw new Error('MODAL_LLM_URL not set');
  const startTime = new Date().toISOString();
  const t0 = Date.now();
  pulse('llm', 'busy', { detail: name === 'answer-question' ? 'answering your question' : 'writing the moment' });
  try {
    const r = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'moment', messages, temperature: 0.4, max_tokens, ...(json ? { response_format: { type: 'json_object' } } : {}) }),
      signal: AbortSignal.timeout(90000),
    });
    if (!r.ok) throw new Error(`LLM ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const d = await r.json();
    const out = d.choices[0].message.content;
    pulse('llm', 'done', { ms: Date.now() - t0, detail: `${d.usage?.completion_tokens ?? '?'} tokens` });
    tr.generation({ name, model: 'Qwen2.5-14B-Instruct on Modal (vLLM, L40S)', input: messages, output: out, startTime, usage: d.usage });
    return out;
  } catch (e) {
    tr.generation({ name, model: 'moment', input: messages, startTime, error: e.message });
    pulse('llm', 'error');
    throw e;
  }
}

function context(t) {
  return {
    summary: m.getMatchSummary(t),
    midfield_battle: m.getMidfield(t),
    team_stats_whole_match: m.getTeamStats(t),
    team_stats_last_10_min: m.getTeamStats(t, { last_minutes: 10 }),
    momentum_last_20_min: m.getMomentum(t).slice(-4),
    recent_events: m.getEvents(t, { last_minutes: 10, limit: 12 }).map((e) => `${e.minute} ${e.text}`),
    lineups: m.getLineups(t),
  };
}

const MOMENT_SYSTEM = `You are the Moment Machine, a live analyst on a Fulham fan's second screen at Craven Cottage.
You get live match data and an injury-risk model's output. Explain what is happening RIGHT NOW and what is likely to happen next.
Be specific: name players and quote at least two exact numbers from the data (stamina, duels lost, duel win %, possession, midfield count like "4v2").
Compare the last 10 minutes with earlier. Never invent stats. Only suggest substitutes from lineups.available_substitutes, matching the position that needs help.
"midfield_battle" says how many central midfielders each side has (e.g. 4v2) and their remaining energy: an overload is the key tactical story when present.
Use alert "danger" when a goal looks likely soon, "warning" when a problem is building, "none" otherwise.
Write like a sharp pundit talking to a fan, short sentences, no jargon.
Reply as JSON: {"headline": "max 7 punchy words", "fatigue": "1-2 sentences", "injury_risk": "1-2 sentences", "tactics": "1-2 sentences", "watch_for": "1 sentence: what will happen next if nothing changes", "alert": "none" | "warning" | "danger"}`;

// fallback card from data only, so the page still works if the LLM is down
function fallbackCard(t, risk) {
  const top = risk.players[0];
  const last = m.getTeamStats(t, { last_minutes: 10 }).Fulham;
  return {
    headline: top && top.level === 'high' ? `${top.player} is at high injury risk` : 'Match update',
    fatigue: top ? `${top.player}: ${top.reasons.join("; ") || `stamina ${Math.round(top.stamina)}/100`}.` : "",
    injury_risk: risk.players.filter((p) => p.level !== 'low').map((p) => `${p.player} (${p.level})`).join(', ') || 'No players flagged.',
    tactics: `Fulham won ${last.midfield_duel_win_pct ?? '–'}% of midfield duels in the last 10 minutes with ${last.possession_pct ?? '–'}% possession.`,
    watch_for: '', alert: top && top.level === 'high' ? 'warning' : 'none', offline: true,
  };
}

async function generateMoment(t, trigger) {
  const tr = lf.trace('moment', { clock: m.clockAt(t), trigger }, { t });
  const risk = await getRisk(t, tr);
  let card;
  try {
    const raw = await llmChat(tr, 'explain-moment', [
      { role: 'system', content: MOMENT_SYSTEM },
      { role: 'user', content: JSON.stringify({ trigger, clock: m.clockAt(t), injury_risk_model: risk.players.slice(0, 6), ...context(t) }) },
    ], { json: true });
    card = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  } catch (e) {
    console.error('[moment]', e.message);
    card = fallbackCard(t, risk);
  }
  // never let the model miss a building problem: an overload or a high-risk Fulham player is at least a warning
  const mid = m.getMidfield(t);
  const fulhamHigh = risk.players.some((p) => p.team === 'Fulham' && p.level === 'high');
  if (!['warning', 'danger'].includes(card.alert) && (mid.overload === 'away' || fulhamHigh)) card.alert = 'warning';
  const moment = {
    t, clock: m.clockAt(t), trigger, card, trace_id: tr.id,
    risk: risk.players.slice(0, 22).map(({ player, team, position, stamina, risk: score, level, reasons }) => ({ player, team, position, stamina, risk: score, level, reasons })),
    sources: { data: risk.data_source, clickhouse: risk.clickhouse, risk_model: risk.model_source, llm: card.offline ? 'offline' : 'modal' },
  };
  tr.end({ card, top_risk: moment.risk.slice(0, 3) });
  return moment;
}

async function ask(t, question) {
  const tr = lf.trace('ask', { clock: m.clockAt(t), question }, { t });
  const risk = await getRisk(t, tr);
  const answer = await llmChat(tr, 'answer-question', [
    { role: 'system', content: 'You are the Moment Machine, a live match analyst for Fulham fans. Answer using only the live data provided. Max 45 words: 2-3 short sentences a fan can read at a glance, with one or two key numbers and player names.' },
    { role: 'user', content: JSON.stringify({ question, clock: m.clockAt(t), injury_risk_model: risk.players.slice(0, 8), ...context(t) }) },
  ], { max_tokens: 350 });
  tr.end({ answer });
  return { answer, trace_id: tr.id };
}

// ---------------------------------------------------------------- what-if ("Make the call")
const GROUP = { GK: 'gk', CB: 'def', RB: 'def', LB: 'def', DM: 'mid', CM: 'mid', AM: 'mid', LW: 'att', RW: 'att', ST: 'att' };

function scenarios(t) {
  const lu = m.getLineups(t).Fulham;
  if (!lu.substitutions_remaining) return [];
  const on = lu.on_pitch.filter((p) => p.position !== 'GK');
  const bench = lu.available_substitutes.filter((p) => p.position !== 'GK');
  const central = on.filter((p) => GROUP[p.position] === 'mid');
  const avg = (xs) => xs.reduce((s, p) => s + p.stamina, 0) / Math.max(1, xs.length);
  const effect = (off) => {
    const gain = (100 - off.stamina) / 100;
    if (GROUP[off.position] === 'mid') {
      const delta = (0.4 * (avg(central.map((p) => (p.name === off.name ? { stamina: 100 } : p))) - avg(central))) / 100;
      return { home_mult: 1 + 2.5 * delta, away_mult: 1 - 2.5 * delta };
    }
    if (GROUP[off.position] === 'def') return { home_mult: 1, away_mult: 1 - gain * 0.25 };
    return { home_mult: 1 + gain * 0.25, away_mult: 1 };
  };
  const options = [{ name: 'No change', off: null, on: null, home_mult: 1, away_mult: 1 }];
  for (const off of [...on].sort((a, b) => a.stamina - b.stamina).slice(0, 3)) {
    const sub = bench.find((b) => b.position === off.position) || bench.find((b) => GROUP[b.position] === GROUP[off.position]);
    if (sub) options.push({ name: `${sub.name} for ${off.name}`, off: off.name, on: sub.name, on_id: sub.id, off_id: off.id, on_position: sub.position, ...effect(off) });
  }
  return options.map((o) => ({ ...o, home_mult: Math.round(o.home_mult * 1000) / 1000, away_mult: Math.round(o.away_mult * 1000) / 1000 }));
}

function simulateLocal(p) { // same model as SIM_CODE in modal_app.py
  return p.scenarios.map((sc) => {
    let w = 0, d = 0, l = 0; const N = 20000;
    for (let k = 0; k < N; k++) {
      let h = p.score[0], a = p.score[1];
      for (let i = 0; i < p.remaining_minutes; i++) { if (Math.random() < p.home_rate * sc.home_mult) h++; if (Math.random() < p.away_rate * sc.away_mult) a++; }
      if (h > a) w++; else if (h === a) d++; else l++;
    }
    return { ...sc, win: w / N, draw: d / N, loss: l / N, sims: N, sandbox_id: null };
  });
}

async function whatIf(t) {
  const tr = lf.trace('make-the-call', { clock: m.clockAt(t) }, { t });
  const sc = scenarios(t);
  const s = m.scoreAt(t);
  const last15 = m.getTeamStats(t, { last_minutes: 15 });
  const mins = Math.max(1, Math.min(15, Math.floor(t / 60)));
  const payload = {
    score: [s.home, s.away],
    remaining_minutes: Math.max(0, m.meta.total_minutes - Math.floor(t / 60)),
    home_rate: Math.max(0.004, last15.Fulham.xg / mins),
    away_rate: Math.max(0.004, last15['Thames Athletic'].xg / mins),
    scenarios: sc,
  };
  const out = await tr.span('simulate-in-sandboxes', payload, async () => {
    if (env('MODAL_WHATIF_URL')) {
      const t0 = Date.now();
      pulse('sandbox', 'busy', { n: payload.scenarios.length, detail: `starting ${payload.scenarios.length} sandboxes` });
      try {
        const r = await fetch(env('MODAL_WHATIF_URL'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(120000) });
        if (r.ok) {
          const results = (await r.json()).results;
          pulse('sandbox', 'done', { ms: Date.now() - t0, n: results.length, ids: results.map((x) => x.sandbox_id), detail: `${results.length} sandboxes · ${(results.length * 20000).toLocaleString('en-GB')} sims` });
          return { source: 'modal-sandboxes', results };
        }
        console.error('[modal what_if]', r.status, (await r.text()).slice(0, 200));
      } catch (e) { console.error('[modal what_if]', e.message); }
      pulse('sandbox', 'error');
    }
    return { source: 'local', results: simulateLocal(payload) };
  });
  const result = { clock: m.clockAt(t), ...payload, ...out, trace_id: tr.id };
  tr.end(out.results.map((r) => ({ name: r.name, win: r.win, draw: r.draw, loss: r.loss })));
  return result;
}

module.exports = { generateMoment, ask, whatIf, scenarios };
