# The Moment Machine

Built solo at kickoff(), the EA Sports FC 27 Competition + Hack Night at Craven Cottage, for Modal's challenge: live models that explain fatigue, injury risk and tactics as the game unfolds.

Match insight usually arrives after the moment has passed. The Moment Machine is a second screen for a fan in the stand that sees the moment coming. It warns you a player is fading before the goal goes in, and then lets you make the manager's call.

## What it does

- **Moment cards.** On every key event (goal, sub, tactical change, card, turnover) and every few minutes, an LLM on a Modal GPU reads the live data and explains what's happening: fatigue, injury risk, tactics, and what to watch for next.
- **Injury-risk model.** Every player on the pitch is scored from live load: stamina, the drop in running output over the last 10 minutes, and duel load. It runs on Modal.
- **Make the call.** Pick a substitution and each option is simulated 20,000 times in its own **Modal Sandbox**, in parallel. You get win, draw and loss odds for each.
- **Ask the analyst.** Ask questions like "why are we losing the midfield?" and get answers from the live data.

## How it's built

```
match replay (live feed) ──► ClickHouse (events, per-minute player and team load)
                                 │  SQL: risk inputs per player, last 10 min vs whole match
                                 ▼
                          Modal: risk model ──► Modal GPU: LLM (vLLM, Qwen2.5-14B) ──► moment card
                                                                                        │
Make the call ──► Modal: what_if ──► one Modal Sandbox per substitution option ─────────┤
                                                                                        ▼
                                              Langfuse trace per moment / question / simulation
```

| Piece | Where |
|---|---|
| LLM, risk model, Sandbox simulator | [modal_app.py](modal_app.py) |
| Pipeline: data → risk → LLM, traced | [lib/moments.js](lib/moments.js) |
| Streaming into ClickHouse, risk SQL | [lib/clickhouse.js](lib/clickhouse.js) |
| Langfuse tracing | [lib/langfuse.js](lib/langfuse.js) |
| Live replay server (SSE) | [server.js](server.js) |
| Fan's screen | [public/index.html](public/index.html) |
| Match data and queries | [data/match.json](data/match.json), [lib/match.js](lib/match.js) |

## Run it

```
pip install modal && modal setup
modal deploy modal_app.py          # prints three URLs
cp .env.example .env               # paste the URLs, plus optional ClickHouse and Langfuse keys
npm start                          # http://localhost:3000, no npm install needed
```

Every integration is optional. Without a URL or key, that piece falls back to a local version and the page keeps working.

## The match

The match is fictional: Fulham v Thames Athletic, 2-2 (players, opponent and stats are made up). It's generated with a scripted storyline by [scripts/generate-match.js](scripts/generate-match.js). After 56' Thames switch to a midfield diamond, Fulham's holding midfielder tires and gets overrun, Thames score twice, and a fresh substitute rescues a draw.

The match data, replay server and page were prepared before hacking started, as shared scaffolding. The Modal, ClickHouse, Langfuse and moment pieces were built during the hack.
