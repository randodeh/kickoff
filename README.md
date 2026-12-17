# The Moment Machine

Built solo at kickoff(), the EA Sports FC 27 Competition + Hack Night at Craven Cottage, for Modal's challenge: live models that explain fatigue, injury risk and tactics as the game unfolds.

**Live:** https://randodeh--moment-machine-site-site.us-east.modal.run · phones join at `/play` · stadium screen at `/screen`

Match insight usually arrives after the moment has passed. The Moment Machine sees the moment coming, shows it on the big screen like an esports broadcast, and turns the whole stand into players: scan the QR code, react, predict and make the manager's call.

## What it does

**On the big screen (Modal does the thinking)**
- **The AI caster.** On every key event and every few minutes, Qwen2.5-14B on a Modal GPU reads the live data and calls the moment in seven words ("Okafor fading, Thames overrun midfield"), with the numbers behind it.
- **Injury-risk model** on Modal scores every player from live load: stamina, the drop in running over the last 10 minutes, and duel load. Tired players flash on the pitch and on their cards.
- **What-if simulator.** Each substitution option runs 20,000 simulations in its own **Modal Sandbox**, in parallel.
- **Player portraits** generated on a Modal GPU (SDXL-Turbo).
- **Engine room.** Every Modal and ClickHouse call lights up live, so you can see what's running.

**On fans' phones (ClickHouse is the game server)**
- **Live reactions.** After a goal, card, sub or big mistake, a 10-second window opens: 🔥 👏 😱 😂 😤 😢. The winning emoji is stamped on the stadium screen.
- **Predictions.** When the AI raises a warning, fans get "Will Thames score in the next 10 minutes?". Right answers pay +100.
- **Crowd vs Modal vs Manager.** When Fulham tire, fans vote for a sub while Modal Sandboxes simulate every option. Then the real manager decides. Fans who agreed get +150.
- **Rewards.** Points unlock matchday perks: a half-time drink at 100, 10% off the shop at 250, £5 off the next ticket at 500 (example rewards).
- **Fill the stand.** One button generates 24,000 fans and 84,000 rows inside ClickHouse. The vote bars, noise meter and leaderboard keep updating live.

## How ClickHouse is used

- Every match event and every per-minute player and team load row streams into ClickHouse as it happens.
- **Materialized views** (`AggregatingMergeTree`) roll the match into 5-minute "rounds". An **ASOF JOIN** checks whether the AI's warning came before the goal ("Called it").
- The risk model's inputs are one SQL query per moment, and the query text is shown on the page.
- **Every fan tap is a row** in `fan_events`. Materialized views keep `vote_tally` and `crowd_noise` (both `SummingMergeTree`) live, so the big screen asks "YES vs NO right now?" and "taps in the last 10 seconds?" every second and gets answers in milliseconds.
- **Payouts are one query:** `INSERT INTO fan_points SELECT fan, 100 … FROM fan_events WHERE choice = outcome`, the same for 2 fans or 24,000.
- The 24,000 simulated fans are generated inside ClickHouse with `numbers()`.

## How it's built

```
match feed ─► ClickHouse (events, player/team load, MVs) ─► Modal risk model ─► Modal GPU LLM ─► moment
                                                                                                  │
fans' phones ─► ClickHouse fan_events ─► MVs: vote_tally, crowd_noise ─► big screen (1 s)         │
                         │                                                                        ▼
                         └─► one-query payouts ─► leaderboard          Modal Sandboxes ─► Crowd vs Modal vs Manager
Everything above is served by one Node container hosted on Modal (modal_site.py).
```

| Piece | Where |
|---|---|
| LLM, risk model, Sandbox simulator | [modal_app.py](modal_app.py) |
| Hosting the whole app on Modal | [modal_site.py](modal_site.py) |
| Portrait generator | [modal_faces.py](modal_faces.py) |
| Pipeline: data → risk → LLM | [lib/moments.js](lib/moments.js) |
| Match data in ClickHouse, rounds, Called it | [lib/clickhouse.js](lib/clickhouse.js) |
| The crowd game on ClickHouse | [lib/fans.js](lib/fans.js) |
| Live server (SSE) | [server.js](server.js) |
| Big screen / phone page | [public/index.html](public/index.html), [public/play.html](public/play.html) |

## Run it

```
pip install modal && modal setup
modal deploy modal_app.py          # prints the model URLs
cp .env.example .env               # paste the URLs, plus ClickHouse keys
npm start                          # http://localhost:3000, no npm install needed
modal deploy modal_site.py         # or host the whole thing on Modal
```

Every integration is optional. Without a URL or key, that piece falls back to a local version and the page keeps working.

## The match

The match is fictional: Fulham v Thames Athletic, 2-2. The players, opponent and stats are made up, so the demo is repeatable. It's generated with a scripted storyline by [scripts/generate-match.js](scripts/generate-match.js). After 56' Thames switch to a midfield diamond, Fulham's holding midfielder tires and gets overrun, Thames score twice, and a fresh substitute rescues a draw. The engine takes any event feed through the same pipeline.

The match data, replay server and first page were prepared before hacking started, as shared scaffolding. The Modal, ClickHouse, crowd game and moment pieces were built during the hack.
