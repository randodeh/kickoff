#!/usr/bin/env node
// Generates data/match.json: a fictional, seeded match with a scripted storyline.
// Fulham v Thames Athletic (fictional opponent, fictional players).
//
// Storyline (useful demo moments):
//   1st half   Fulham dominate, Mensah scores 23'.
//   56'        Thames switch to a 4-4-2 diamond: four central mids v Fulham's two.
//   56'-79'    Okafor (Fulham DM) tires fast, loses duels and the ball. Thames score 68' and 77'.
//              Hollis (Fulham LB) is on a yellow and keeps fouling.
//   80'        Fulham bring on Hale (fresh DM) and Grant (LB). Midfield steadies.
//   88'        Petit (sub) equalises. 2-2.
//
// Run: node scripts/generate-match.js   (SEED=n to vary filler events)

const fs = require('fs');
const path = require('path');

const SEED = Number(process.env.SEED || 2026);
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);
const r = (a, b) => a + rand() * (b - a);
const ri = (a, b) => Math.floor(r(a, b + 1));
const chance = (p) => rand() < p;
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
function wpick(items, weight) {
  const ws = items.map(weight);
  let total = ws.reduce((s, w) => s + w, 0);
  let x = rand() * total;
  for (let k = 0; k < items.length; k++) { x -= ws[k]; if (x <= 0) return items[k]; }
  return items[items.length - 1];
}

// ---------- clock ----------
const FIRST_ADDED = 2;
const SECOND_ADDED = 4;
const FIRST_HALF_LEN = 45 + FIRST_ADDED; // indices 0..46
const TOTAL = FIRST_HALF_LEN + 45 + SECOND_ADDED; // 96 played minutes
// index i = the (i+1)th minute played.
function clock(i) {
  if (i < FIRST_HALF_LEN) {
    const m = i + 1;
    return m <= 45 ? { half: 1, minute: m, added: 0, display: `${m}'` } : { half: 1, minute: 45, added: m - 45, display: `45+${m - 45}'` };
  }
  const m = i - FIRST_HALF_LEN + 46;
  return m <= 90 ? { half: 2, minute: m, added: 0, display: `${m}'` } : { half: 2, minute: 90, added: m - 90, display: `90+${m - 90}'` };
}
// football minute (+added) -> index
function at(minute, added = 0, half = minute <= 45 ? 1 : 2) {
  return half === 1 ? minute - 1 + added : FIRST_HALF_LEN + (minute - 46) + added;
}

// ---------- teams & players ----------
const teams = {
  home: { key: 'home', name: 'Fulham', short: 'FUL', formation: '4-2-3-1' },
  away: { key: 'away', name: 'Thames Athletic', short: 'THA', formation: '4-3-3' },
};
const P = (id, team, number, name, pos, starter, profile) => ({ id, team, number, name, pos, starter, profile });
const players = [
  P('H1', 'home', 1, 'Marco Lindqvist', 'GK', true, 'Commanding keeper, good distributor'),
  P('H2', 'home', 2, 'Jayden Pryce', 'RB', true, 'Overlapping full-back'),
  P('H4', 'home', 4, 'Tomás Ferreira', 'CB', true, 'Ball-playing centre-back'),
  P('H5', 'home', 5, 'Callum Reid', 'CB', true, 'Aerial, no-nonsense centre-back'),
  P('H3', 'home', 3, 'Ryan Hollis', 'LB', true, 'Aggressive full-back, picks up cards'),
  P('H6', 'home', 6, 'Samuel Okafor', 'DM', true, 'Holding midfielder, screens the back four'),
  P('H8', 'home', 8, 'Elliot Marsh', 'CM', true, 'Box-to-box, progressive passer'),
  P('H7', 'home', 7, 'Kai Nakamura', 'RW', true, 'Inverted winger, cuts inside'),
  P('H10', 'home', 10, 'Mateo Rossi', 'AM', true, 'Creative No.10'),
  P('H11', 'home', 11, 'Dylan Achterberg', 'LW', true, 'Direct winger'),
  P('H9', 'home', 9, 'Isaac Mensah', 'ST', true, 'Penalty-box striker'),
  P('H12', 'home', 12, 'Sam Whitby', 'GK', false, 'Back-up keeper'),
  P('H15', 'home', 15, 'Victor Lund', 'CB', false, 'Tall centre-back, good in the air'),
  P('H14', 'home', 14, 'Ollie Grant', 'LB', false, 'Defensive full-back, disciplined'),
  P('H16', 'home', 16, 'Tom Hale', 'DM', false, 'Ball-winning midfielder, very high work rate'),
  P('H18', 'home', 18, 'Jonah Byrne', 'CM', false, 'Technical midfielder, keeps possession'),
  P('H17', 'home', 17, 'Noah Petit', 'ST', false, 'Pacey forward, impact sub'),
  P('H19', 'home', 19, 'Rui Matos', 'RW', false, 'Young winger, dribbler'),

  P('A1', 'away', 1, 'Pieter de Vries', 'GK', true, 'Shot-stopper'),
  P('A2', 'away', 2, 'Harvey Cole', 'RB', true, 'Steady full-back'),
  P('A5', 'away', 5, 'Abdou Diallo', 'CB', true, 'Quick centre-back'),
  P('A6', 'away', 6, 'James Whitlock', 'CB', true, 'Captain, organiser'),
  P('A3', 'away', 3, "Finn O'Rourke", 'LB', true, 'Attacking full-back'),
  P('A4', 'away', 4, 'Rafael Costa', 'DM', true, 'Deep-lying playmaker'),
  P('A8', 'away', 8, 'Ben Ashworth', 'CM', true, 'Hard-running midfielder'),
  P('A10', 'away', 10, 'Yusuf Demir', 'CM', true, 'Long-range shooter'),
  P('A7', 'away', 7, 'Leo Marchetti', 'RW', true, 'Tricky winger'),
  P('A11', 'away', 11, 'Jamal Price', 'LW', true, 'Pacey winger'),
  P('A9', 'away', 9, 'Viktor Sandberg', 'ST', true, 'Target man, clinical'),
  P('A13', 'away', 13, 'Nils Berg', 'GK', false, 'Back-up keeper'),
  P('A15', 'away', 15, 'Ethan Moss', 'CB', false, 'Centre-back'),
  P('A18', 'away', 18, 'Arlo Fenwick', 'CM', false, 'Energetic presser, wins second balls'),
  P('A19', 'away', 19, 'Kofi Asante', 'ST', false, 'Strong forward, holds up the ball'),
  P('A20', 'away', 20, 'Dani Ortega', 'CM', false, 'Experienced game manager'),
  P('A17', 'away', 17, 'Felix Brandt', 'RW', false, 'Winger'),
];
const byId = Object.fromEntries(players.map((p) => [p.id, p]));
const ROLE = {
  GK: { drain: 0.12, dist: 0.5, spr: 0.01, pass: 0.6, duel: 0.05, shoot: 0 },
  CB: { drain: 0.32, dist: 0.85, spr: 0.08, pass: 1.1, duel: 0.4, shoot: 0.15 },
  RB: { drain: 0.46, dist: 1.0, spr: 0.3, pass: 0.9, duel: 0.5, shoot: 0.2 },
  LB: { drain: 0.46, dist: 1.0, spr: 0.3, pass: 0.9, duel: 0.5, shoot: 0.2 },
  DM: { drain: 0.5, dist: 1.05, spr: 0.16, pass: 1.4, duel: 1.3, shoot: 0.3 },
  CM: { drain: 0.52, dist: 1.08, spr: 0.22, pass: 1.3, duel: 1.1, shoot: 0.7 },
  AM: { drain: 0.48, dist: 1.0, spr: 0.25, pass: 1.0, duel: 0.6, shoot: 1.4 },
  RW: { drain: 0.54, dist: 1.0, spr: 0.4, pass: 0.7, duel: 0.5, shoot: 1.5 },
  LW: { drain: 0.54, dist: 1.0, spr: 0.4, pass: 0.7, duel: 0.5, shoot: 1.5 },
  ST: { drain: 0.48, dist: 0.95, spr: 0.35, pass: 0.5, duel: 0.5, shoot: 3 },
};
const CENTRAL = new Set(['DM', 'CM', 'AM']);
const other = (team) => (team === 'home' ? 'away' : 'home');

// ---------- story phases ----------
function phase(c) {
  if (c.half === 1) return 'home_control';
  if (c.minute < 56) return 'even';
  if (c.minute < 80) return 'away_overload';
  return 'home_recover';
}
const PHASE = {
  home_control: { dom: 0.6, duel: 0.56, terr: [0.22, 0.43, 0.35] },
  even: { dom: 0.54, duel: 0.52, terr: [0.27, 0.45, 0.28] },
  away_overload: { dom: 0.36, duel: 0.4, terr: [0.41, 0.41, 0.18] },
  home_recover: { dom: 0.5, duel: 0.54, terr: [0.28, 0.42, 0.3] },
};

// ---------- scripted events ----------
const scripted = [];
const S = (minute, added, s, ev) => scripted.push({ i: at(minute, added), s, ...ev });
S(1, 0, 0, { type: 'kickoff', team: 'home', text: 'Kick-off at Craven Cottage! Fulham get us under way.', announcement: 'Welcome to Craven Cottage for Fulham against Thames Athletic. Enjoy the match.' });
S(14, 0, 20, { type: 'stadium', text: 'Stadium announcement.', announcement: 'Supporters are reminded that smoking and vaping are not permitted anywhere inside the stadium.' });
S(23, 0, 31, { type: 'goal', team: 'home', player: 'H9', secondary: 'H10', xg: 0.34, zone: 'att', text: 'GOAL! Rossi threads a pass between the centre-backs and Mensah slots it low into the far corner.' });
S(34, 0, 12, { type: 'yellow_card', team: 'away', player: 'A8', secondary: 'H10', zone: 'mid', text: 'Yellow card for Ashworth after a cynical trip on Rossi as he tried to break.' });
S(40, 0, 5, { type: 'stadium', text: 'Stadium announcement.', announcement: 'Half-time refreshments: the Riverside Stand concourse is busiest. Shorter queues are in the Johnny Haynes Stand.' });
S(45, 0, 50, { type: 'added_time', text: 'The fourth official shows two added minutes.', announcement: 'There will be a minimum of two minutes of added time.' });
S(45, 2, 58, { type: 'half_time', text: 'Half-time. Fulham in control and deservedly ahead.' });
S(46, 0, 0, { type: 'kickoff', team: 'away', text: 'Second half under way. Thames Athletic kick off.' });
S(52, 0, 40, { type: 'yellow_card', team: 'home', player: 'H3', secondary: 'A7', zone: 'def', text: 'Hollis goes into the book for a late challenge on Marchetti.' });
S(56, 0, 10, { type: 'substitution', team: 'away', player: 'A18', secondary: 'A11', text: 'Thames change: Fenwick on, Price off.' });
S(56, 0, 15, { type: 'tactic', team: 'away', formation: '4-4-2 diamond', text: 'Tactical switch: Thames move to a 4-4-2 diamond. Fenwick joins Costa, Ashworth and Demir: four central midfielders against Fulham\'s two-man pivot of Okafor and Marsh.' });
S(59, 0, 22, { type: 'turnover', team: 'home', player: 'H6', secondary: 'A18', zone: 'mid', text: 'Okafor is caught in possession by Fenwick in the centre circle.' });
S(62, 0, 8, { type: 'turnover', team: 'home', player: 'H6', secondary: 'A8', zone: 'mid', text: 'Okafor is a step slow; Ashworth nicks it off him and Thames break.' });
S(64, 0, 44, { type: 'shot', team: 'away', player: 'A9', outcome: 'saved', xg: 0.21, zone: 'att', text: 'Sandberg turns and shoots, Lindqvist saves well down to his left.' });
S(65, 0, 30, { type: 'turnover', team: 'home', player: 'H6', secondary: 'A10', zone: 'mid', text: 'Another loose pass from Okafor, picked off by Demir. Fulham are being overrun in midfield.' });
S(66, 0, 18, { type: 'foul', team: 'home', player: 'H3', secondary: 'A7', zone: 'def', text: 'Hollis clips Marchetti again. He is fortunate to escape a second yellow.' });
S(68, 0, 10, { type: 'turnover', team: 'home', player: 'H6', secondary: 'A18', zone: 'mid', text: 'Fenwick presses Okafor and wins the ball high up the pitch...' });
S(68, 0, 42, { type: 'goal', team: 'away', player: 'A9', secondary: 'A18', xg: 0.41, zone: 'att', text: 'GOAL! Fenwick feeds Sandberg, who finishes first time. Thames are level.' });
S(70, 0, 5, { type: 'substitution', team: 'away', player: 'A19', secondary: 'A7', text: 'Thames change: Asante on, Marchetti off.' });
S(71, 0, 36, { type: 'foul', team: 'home', player: 'H6', secondary: 'A18', zone: 'mid', text: 'Okafor arrives late on Fenwick. He looks out on his feet.' });
S(72, 0, 50, { type: 'turnover', team: 'home', player: 'H6', secondary: 'A10', zone: 'mid', text: 'Okafor loses another duel to Demir in midfield.' });
S(73, 0, 20, { type: 'yellow_card', team: 'away', player: 'A4', secondary: 'H8', zone: 'mid', text: 'Costa is booked for bringing down Marsh.' });
S(75, 0, 12, { type: 'turnover', team: 'home', player: 'H6', secondary: 'A9', zone: 'def', text: 'Sandberg robs Okafor on the edge of his own box. Reid clears.' });
S(76, 0, 33, { type: 'foul', team: 'home', player: 'H3', secondary: 'A19', zone: 'def', text: 'Hollis fouls Asante. The referee has a long word with him.' });
S(77, 0, 25, { type: 'goal', team: 'away', player: 'A10', secondary: 'A4', xg: 0.07, zone: 'att', text: 'GOAL! Demir is given far too much space 25 yards out and curls it into the top corner. Thames lead!' });
S(80, 0, 2, { type: 'substitution', team: 'home', player: 'H16', secondary: 'H6', text: 'Fulham change: Hale on, Okafor off.' });
S(80, 0, 4, { type: 'substitution', team: 'home', player: 'H14', secondary: 'H3', text: 'Fulham change: Grant on, Hollis off.' });
S(80, 0, 8, { type: 'tactic', team: 'home', formation: '4-3-3', text: 'Fulham respond: they switch to a midfield three. Hale comes in alongside Marsh, with Rossi dropping deeper, to stop the overload.' });
S(84, 0, 6, { type: 'substitution', team: 'home', player: 'H17', secondary: 'H11', text: 'Fulham change: Petit on, Achterberg off.' });
S(85, 0, 0, { type: 'stadium', text: 'Stadium announcement.', announcement: 'After the final whistle Putney Bridge station will be very busy. Please allow extra time for your journey home.' });
S(87, 0, 40, { type: 'tackle', team: 'home', player: 'H16', zone: 'mid', text: 'Hale wins it back in midfield with a crunching tackle on Fenwick.' });
S(88, 0, 5, { type: 'goal', team: 'home', player: 'H17', secondary: 'H8', xg: 0.38, zone: 'att', text: 'GOAL! Marsh plays it in behind and the substitute Petit races clear to finish. 2-2!' });
S(89, 0, 30, { type: 'substitution', team: 'away', player: 'A20', secondary: 'A10', text: 'Thames change: Ortega on, Demir off.' });
S(90, 0, 45, { type: 'added_time', text: 'Four minutes of added time.', announcement: 'There will be a minimum of four minutes of added time.' });
S(90, 2, 20, { type: 'yellow_card', team: 'away', player: 'A20', zone: 'def', text: 'Ortega booked for time-wasting.' });
S(90, 4, 58, { type: 'full_time', text: 'Full-time at Craven Cottage. Fulham 2-2 Thames Athletic.' });

// ---------- simulate ----------
const onPitch = { home: new Set(), away: new Set() };
players.filter((p) => p.starter).forEach((p) => onPitch[p.team].add(p.id));
const stamina = Object.fromEntries(players.map((p) => [p.id, 100]));
const events = [];
const minutes = [];

function extraDrain(p, c) {
  if (p.id === 'H6' && c.half === 2 && c.minute >= 56) return 0.95; // Okafor overrun by the diamond
  if (p.id === 'H3' && c.half === 2 && c.minute >= 52) return 0.2; // Hollis on a yellow, chasing Marchetti
  if (p.team === 'away' && CENTRAL.has(p.pos) && c.half === 2 && c.minute >= 56) return -0.08; // diamond shares the load
  return 0;
}
const lineup = (team) => [...onPitch[team]].map((id) => byId[id]);

const SHOT_TEXT = {
  saved: (n, gk) => pick([`${n} tests the keeper from distance. ${gk} holds on.`, `${n} gets a shot away; ${gk} parries it clear.`, `Good save by ${gk} to keep out ${n}.`]),
  off_target: (n) => pick([`${n} fires over from the edge of the box.`, `${n} drags a shot wide of the far post.`, `${n} snatches at it and the ball flies off target.`]),
  blocked: (n) => pick([`${n}'s shot is blocked by a defender.`, `${n} shoots but it deflects behind off a body.`]),
};

for (let i = 0; i < TOTAL; i++) {
  const c = clock(i);
  const ph = PHASE[phase(c)];
  if (i === FIRST_HALF_LEN) players.forEach((p) => (stamina[p.id] = Math.min(100, stamina[p.id] + 5))); // half-time recovery

  const pHome = clamp(ph.dom + r(-0.07, 0.07), 0.22, 0.78);
  let terr = ph.terr.map((x) => Math.max(0.05, x + r(-0.05, 0.05)));
  const tsum = terr.reduce((a, b) => a + b, 0);
  terr = terr.map((x) => round(x / tsum, 3));

  const rec = {
    i, ...c, phase: phase(c),
    territory: { def: terr[0], mid: terr[1], att: terr[2] }, // from Fulham's perspective
    team: {}, players: {},
  };

  // central-midfield stamina balance affects duels
  const avgCentral = (team) => {
    const ps = lineup(team).filter((p) => CENTRAL.has(p.pos));
    return ps.reduce((s, p) => s + stamina[p.id], 0) / Math.max(1, ps.length);
  };
  const homeDuelP = clamp(ph.duel + ((avgCentral('home') - avgCentral('away')) / 100) * 0.4, 0.2, 0.8);

  for (const team of ['home', 'away']) {
    const share = team === 'home' ? pHome : 1 - pHome;
    rec.team[team] = { possession: round(share, 3), passes: 0, passes_completed: 0, mid_duels_won: 0, mid_duels_lost: 0 };
    for (const p of lineup(team)) {
      const role = ROLE[p.pos];
      const st = stamina[p.id];
      rec.players[p.id] = {
        stamina: 0,
        distance_km: round(0.118 * role.dist * (0.65 + 0.35 * (st / 100)) * r(0.9, 1.1), 3),
        sprints: chance(role.spr * (0.4 + 0.6 * (st / 100))) ? ri(1, 2) : 0,
        passes: 0, passes_completed: 0, duels_won: 0, duels_lost: 0,
        tackles: chance(0.035 * role.duel) ? 1 : 0,
      };
    }
    const nPasses = Math.max(0, Math.round(share * 13 + r(-1.5, 1.5)));
    const tp = lineup(team);
    for (let k = 0; k < nPasses; k++) {
      const p = wpick(tp, (x) => ROLE[x.pos].pass);
      let prob = team === 'home' ? 0.87 : 0.84;
      if (CENTRAL.has(p.pos) && rec.phase === 'away_overload') prob += team === 'home' ? -0.08 : 0.03;
      prob -= (100 - stamina[p.id]) * 0.003;
      const ok = chance(clamp(prob, 0.5, 0.95));
      rec.players[p.id].passes++; rec.team[team].passes++;
      if (ok) { rec.players[p.id].passes_completed++; rec.team[team].passes_completed++; }
    }
  }

  const nDuels = ri(4, 8);
  for (let k = 0; k < nDuels; k++) {
    const hp = wpick(lineup('home'), (x) => ROLE[x.pos].duel * (x.id === 'H6' ? 1.4 : 1));
    const ap = wpick(lineup('away'), (x) => ROLE[x.pos].duel);
    const hpP = clamp(homeDuelP - (hp.id === 'H6' && rec.phase === 'away_overload' ? 0.12 : 0), 0.1, 0.9);
    if (chance(hpP)) { rec.players[hp.id].duels_won++; rec.players[ap.id].duels_lost++; rec.team.home.mid_duels_won++; rec.team.away.mid_duels_lost++; }
    else { rec.players[hp.id].duels_lost++; rec.players[ap.id].duels_won++; rec.team.home.mid_duels_lost++; rec.team.away.mid_duels_won++; }
  }

  // stamina drain
  for (const team of ['home', 'away']) for (const p of lineup(team)) {
    stamina[p.id] = clamp(stamina[p.id] - (ROLE[p.pos].drain * r(0.85, 1.15) + extraDrain(p, c)), 25, 100);
    rec.players[p.id].stamina = round(stamina[p.id], 1);
  }

  // filler events (skip kickoff minute and full-time minute)
  if (i > 0 && i < TOTAL - 1 && i !== FIRST_HALF_LEN - 1) {
    for (const team of ['home', 'away']) {
      const dom = team === 'home' ? ph.dom : 1 - ph.dom;
      if (chance(0.05 + 0.16 * dom)) {
        const shooter = wpick(lineup(team), (x) => ROLE[x.pos].shoot);
        const gk = lineup(other(team)).find((x) => x.pos === 'GK');
        const outcome = wpick(['saved', 'off_target', 'blocked'], (o) => ({ saved: 0.4, off_target: 0.38, blocked: 0.22 })[o]);
        const s = ri(2, 50);
        events.push({ i, s, type: 'shot', team, player: shooter.id, outcome, xg: round(r(0.02, 0.16)), zone: 'att', text: SHOT_TEXT[outcome](shooter.name, gk.name) });
        if (outcome !== 'off_target' && chance(0.45)) events.push({ i, s: s + 6, type: 'corner', team, zone: 'att', text: `Corner to ${teams[team].name}.` });
      }
    }
    if (chance(0.2)) {
      const defending = chance(pHome) ? 'away' : 'home';
      const fouler = wpick(lineup(defending), (x) => ROLE[x.pos].duel + 0.2);
      const victim = wpick(lineup(other(defending)), (x) => ROLE[x.pos].duel + 0.3);
      events.push({ i, s: ri(2, 55), type: 'foul', team: defending, player: fouler.id, secondary: victim.id, zone: 'mid', text: `Foul by ${fouler.name} on ${victim.name}.` });
    }
    if (chance(0.03)) {
      const team = chance(pHome) ? 'home' : 'away';
      const p = wpick(lineup(team), (x) => (['ST', 'LW', 'RW'].includes(x.pos) ? 1 : 0.01));
      events.push({ i, s: ri(2, 55), type: 'offside', team, player: p.id, zone: 'att', text: `${p.name} is flagged offside.` });
    }
    if (chance(0.1)) {
      const team = chance(rec.phase === 'away_overload' ? 0.3 : 0.55) ? 'home' : 'away';
      const p = wpick(lineup(team).filter((x) => x.id !== 'H6' || rec.phase !== 'away_overload'), (x) => ROLE[x.pos].duel);
      events.push({ i, s: ri(2, 55), type: 'tackle', team, player: p.id, zone: 'mid', text: `Strong challenge from ${p.name} to win the ball back.` });
    }
  }

  // scripted events in this minute; subs take effect after the minute
  for (const e of scripted.filter((x) => x.i === i)) {
    events.push(e);
    if (e.type === 'substitution') { onPitch[e.team].delete(e.secondary); onPitch[e.team].add(e.player); }
  }
  minutes.push(rec);
}

// ---------- finalise events ----------
events.sort((a, b) => a.i * 60 + a.s - (b.i * 60 + b.s));
const score = { home: 0, away: 0 };
const out = events.map((e, n) => {
  const c = clock(e.i);
  const ev = { id: n + 1, t: e.i * 60 + Math.min(59, e.s), index: e.i, half: c.half, minute: c.minute, added: c.added, display: c.display, type: e.type };
  if (e.team) ev.team = e.team;
  if (e.player) { ev.player = e.player; ev.player_name = byId[e.player].name; }
  if (e.secondary) { ev.secondary = e.secondary; ev.secondary_name = byId[e.secondary].name; }
  for (const k of ['outcome', 'xg', 'zone', 'formation']) if (e[k] !== undefined) ev[k] = e[k];
  ev.text = e.text;
  if (e.type === 'goal') {
    score[e.team]++;
    ev.score = { ...score };
    const p = byId[e.player];
    ev.announcement = `${teams[e.team].name} goal, scored by number ${p.number}, ${p.name}. Time of goal: ${c.minute} minutes. Fulham ${score.home}, Thames Athletic ${score.away}.`;
  } else if (e.type === 'substitution') {
    const on = byId[e.player], off = byId[e.secondary];
    ev.announcement = `Substitution for ${teams[e.team].name}: number ${on.number}, ${on.name}, replaces number ${off.number}, ${off.name}.`;
  } else if (e.type === 'yellow_card') {
    const p = byId[e.player];
    ev.announcement = `Yellow card for ${teams[e.team].name} number ${p.number}, ${p.name}.`;
  } else if (e.type === 'half_time') {
    ev.announcement = `Half-time: Fulham ${score.home}, Thames Athletic ${score.away}.`;
  } else if (e.type === 'full_time') {
    ev.announcement = `Full-time: Fulham ${score.home}, Thames Athletic ${score.away}. Thank you for your support today. Please leave safely.`;
  } else if (e.announcement) ev.announcement = e.announcement;
  return ev;
});

const match = {
  note: 'Fictional match generated by scripts/generate-match.js for demo purposes. Players, opponent and statistics are made up.',
  seed: SEED,
  meta: {
    venue: 'Craven Cottage, London', competition: 'Friendly (simulated)', date: '2026-12-17', referee: 'A. Mitchell',
    home: teams.home, away: teams.away,
    first_half_added: FIRST_ADDED, second_half_added: SECOND_ADDED, total_minutes: TOTAL, first_half_minutes: FIRST_HALF_LEN,
  },
  players,
  events: out,
  minutes,
};
const dest = path.join(__dirname, '..', 'data', 'match.json');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, JSON.stringify(match));
console.log(`Wrote ${dest}: ${out.length} events, ${minutes.length} minutes, final score ${score.home}-${score.away}`);
