# Aviation Defense Dashboard

A counter-UAS prototype for base security operators. It fuses live ADS-B traffic with FAA Remote ID drone broadcasts, separates cooperative traffic from tracks of interest, scores each track with an explainable model, and supports the operator from alert to logged incident and a Cursor-on-Target export for ATAK.

This is a research prototype built on public data. It is not an operational system and makes no claim of one. See [Limitations](#limitations).

## The problem it works on

Around any base, almost every aircraft is ordinary traffic that air traffic control already knows about. A screen that flags all of it buries the one track that matters. The design goal is the opposite: a quiet picture by default, and a loud, explained alert when something non-cooperative approaches a protected zone.

## What it does

| Step | How |
|------|-----|
| Detect | ADS-B from [ADSB.lol](https://adsb.lol/) every 10 s. Remote ID messages from any receiver that POSTs to `/api/remote-id` |
| Separate | A track is **cooperative** when it broadcasts a callsign and an ATC-assigned squawk (not 1200 VFR, not 7500/7600/7700). Cooperative traffic is dimmed, scored no higher than low, and never alerts on zone entry |
| Score | Six weighted factors: proximity to the nearest zone boundary, low-and-slow signature, projected zone entry within 5 min, loitering, abrupt maneuvering, anonymity. The UI shows every factor and the one that drives the score |
| Alert | Zone entry or projected entry by a track of interest, and any emergency squawk. Drones and the base perimeter escalate to critical. Each situation is one alert across polls, not a new alert every 10 s |
| Respond | Acknowledge with a reason (known traffic, false alarm, investigating, escalated) recorded with the operator name and time. Per-track timeline. Log an incident to the database. Export the track as a Cursor-on-Target event for ATAK or WinTAK |
| Locate the pilot | Remote ID broadcasts the control station position. The map draws the pilot and links it to the drone |

## Demo scenario

**Data → Demo scenario** plays a deterministic three-minute recording with no network needed: a real ADS-B snapshot of 44 aircraft over San Antonio, dead-reckoned forward, plus one scripted Remote ID quadcopter.

1. **0:00** About 40 aircraft on the scope, almost all of them cooperative. Alerts stay quiet.
2. **0:15** A Remote ID drone appears 7 km south-southeast, at 90 m and 39 kn, heading for the base. Its pilot appears 300 m behind the launch point. Warnings fire: inside restricted airspace, projected to enter the base perimeter within 5 min.
   The drone scores critical (about 85/100) from the start: low and slow, inside restricted airspace, on a path into the perimeter.
3. **~0:55** Entry is under a minute away, so the alert escalates to critical.
4. **~1:55** The drone crosses the base perimeter, which raises a critical alert.
5. The operator acknowledges it with a reason, opens the timeline, clicks **Center on pilot**, exports CoT and logs the incident.

Space pauses the scenario clock. **Restart** replays it identically.

## Airspace ID trainer

`/training` is a four-minute training shift that drills the identification judgment the dashboard supports. Contacts enter a 60 km radar scope around the base. The operator classifies each one as civilian, friendly or unidentified from what a controller can actually see, and scrambles one of two alert interceptors when the cues are not enough. On visual identification the operator escorts the contact out of the area or diverts it to land. Nothing is engaged: identification and escort is the job.

| Cue | Reads as |
|-----|----------|
| Airline callsign, discrete squawk, filed plan | Civilian. A 7600 squawk is a radio failure, not a threat |
| Valid IFF reply, military callsign, filed plan | Friendly |
| No transponder, VFR 1200 with no plan, or off its filed route, inbound | Unidentified, intercept it |

- **Scoring:** +100 for a correct first classification plus a speed bonus, −100 for a wrong one, +200 for resolving an unidentified contact by intercept, −50 for spending a sortie on verifiable traffic, −300 per breach. Only the first call counts toward accuracy.
- **Win or lose:** hold the four-minute shift. Three unidentified contacts inside the 5 km perimeter lose it.
- **Debrief:** every contact with its truth, the operator's call, time to classify and outcome, plus score, accuracy and misses. **Export debrief** saves it as JSON. **Replay this shift** reruns the same seed.
- **Deterministic:** the simulation is pure functions over a seeded PRNG (`src/lib/trainer.ts`), so a seed plus the operator's actions reproduces a shift exactly.
- **Balance is tested, not guessed:** across ten seeds, an unattended shift loses at least eight, and a scripted operator who follows the briefing wins at least eight with 100% accuracy.

Keys: `N` next unclassified, `1` `2` `3` classify, `S` scramble, `E` escort, `D` divert, `R` release, `Space` pause.

## Architecture

```mermaid
flowchart LR
  A[ADSB.lol API] -->|/api/aircraft, 10 s cache| C
  R[Remote ID receiver<br/>ESP32 / SDR] -->|POST /api/remote-id| RI[(In-memory<br/>latest per UAS)]
  RI --> C
  S[Recorded scenario<br/>src/data] --> C
  C[Track builder<br/>realtime.ts / remoteId.ts] --> T[Threat scoring<br/>threatScoring.ts]
  T --> G[Alert rules<br/>threatIntel.ts]
  G -->|POST /api/alerts| DB[(Postgres on Neon via Prisma<br/>alerts, acks, incidents)]
  T --> UI[Map + operator UI<br/>page.tsx, TacticalMap.tsx]
  DB --> UI
  UI --> X[CoT export<br/>cot.ts]
  UI --> I[Incident log<br/>/api/incidents]
```

### Remote ID ingest

Any receiver that decodes ASTM F3411 broadcasts can feed the dashboard:

```bash
curl -X POST http://localhost:3000/api/remote-id \
  -H "Content-Type: application/json" \
  -d '{"uasId":"1581F5FJD239C001","operatorId":"FA3XXXXXXX","lat":29.45,"lng":-98.47,"altitudeM":90,"speedMps":12,"heading":210,"operatorLat":29.46,"operatorLng":-98.46,"timestamp":1767225600000}'
```

The endpoint validates every field and caps both batch size and track count. Messages older than 30 s drop out.

## Run it

```bash
npm install
npx vercel link            # once, to this Vercel project
npx vercel env pull .env    # database URLs from the Neon integration
npx prisma migrate deploy
npm run dev        # http://localhost:3000
npm test           # scoring, alert rules, Remote ID validation, scenario, CoT
```

## Tech

Next.js 16, React 19, TypeScript, Tailwind CSS 4, Leaflet, Prisma with Postgres (Neon), Vitest. Migrations run during the Vercel build.

## Limitations

- **ADS-B only sees cooperative aircraft.** Most small drones do not transmit it. Without Remote ID, radar or RF detection, a non-compliant drone is invisible to this system.
- **Remote ID is self-reported.** A drone can broadcast false data or nothing at all. A real system cross-checks it against radar or RF.
- **No IFF.** "Cooperative" means talking to ATC, not friendly. Nothing is ever marked friend or hostile.
- **Zones are 2D circles** with no altitude floor or ceiling, and they are not real airspace data.
- **Prediction is straight-line dead reckoning** over 5 minutes, with no turn or intent modeling.
- **Score weights are hand-set**, not trained or validated against labeled incidents.
- **Aircraft photos** come from Wikimedia by type, not this airframe.
- **The Remote ID store is in memory**, so it works on a single server instance only.
- **No authentication.** The API routes validate input but anyone can call them, including writing alerts and incidents to the shared database. Fine for a demo, not for real use.
- **Without a database the app still runs.** Alerts then live in memory and the panel says they are not saved.
- **CoT is a file export**, not a live stream to a TAK Server.

## Next steps

- Stream CoT to a TAK Server over TLS
- Use FAA airspace and TFR data for zones, with altitude bands
- Add an ESP32 Remote ID receiver firmware and a reference build
- Calibrate scoring weights against labeled tracks
- Add operator authentication and a write-once audit log

## License

[MIT](./LICENSE)
