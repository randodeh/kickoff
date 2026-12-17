# kickoff

Built solo at kickoff(), the EA Sports FC 27 Competition + Hack Night at Craven Cottage.

## Run it

```
npm start          # http://localhost:3000, no dependencies needed
```

Press Play to replay a match live. Use the slider to jump to any minute and the dropdown to change speed.

## What's here

- `data/match.json` is a fictional match: Fulham v Thames Athletic, 2-2. Players, opponent and stats are made up. Regenerate it with `npm run generate`.
- `lib/match.js` has match queries (team stats, player fatigue, events, momentum, lineups) that only see the game up to the current minute. It also has `toolSpecs` (Claude format), `mistralTools()` (Mistral format) and `runTool(name, input, t)`.
- `server.js` replays the match over Server-Sent Events. `POST /api/ask` is where the model goes.
- `public/index.html` is the live page: score, event feed with stadium (PA) announcements, stats, momentum and fatigue.

## Prepared before the event

The match data, replay server and page were set up before hacking started, as shared scaffolding. Everything after that point was built during the hack.
