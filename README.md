# IMAP Crash Tracker

Alerts IMAP drivers the moment a crash is reported on their route.

**Crash sources:** NCDOT's DriveNC feed (TIMS, entered by NCDOT/SHP) statewide, plus Charlotte-Mecklenburg Police's live 911 dispatch feed (cmpdinfo.charlottenc.gov) for crashes CMPD gets on I-77, I-85, I-485, I-277 and Independence Blvd (US 74). The same crash from both sources only alerts once.
**Phase 2 (later):** add scanner traffic through the Broadcastify Calls API with speech-to-text.

## How it works

```
DriveNC feed ──every minute──▶ Cloudflare Worker ──▶ web push to every phone signed up for a matching zone
                                     │
                                     └──▶ /api/crashes ──▶ web app (drivers sign in, pick route, live list + beep)
```

- `docs/` – the driver app (plain HTML/JS, served by GitHub Pages).
- `docs/routes.js` – **the route list.** Edit routes here; the worker uses the same file.
- `worker/` – the alert worker (Cloudflare Workers free plan).

**Finding the mile marker:** DriveNC crash reports usually name cross streets, not mile markers. So for each crash the worker looks up the nearest green mile-marker sign to the crash's GPS point in NCDOT's public Mile Markers layer, on the road the report names. If that fails it falls back to an "Exit 189" / "Mile Marker 189" in the text.

A crash counts as **on your route** when it's on your road with a mile marker inside your range (±1 mile).
If the report names your road but gives no mile marker, it shows as **maybe on your route** (when it's inside your area).

## Setup (about 30 minutes)

### 1. DriveNC key
Sign up at https://www.drivenc.gov/developers and request a developer key. The feed allows 10 calls a minute; the worker uses 1.

### 2. Alert worker (deploys from this repo)
1. Cloudflare → **Workers & Pages** → open the `imap-crash-tracker1` worker → **Settings → Build → Connect** → pick GitHub repo `bradgamingyo/imap-crash-tracker`, branch `main`, leave the build settings as they are → **Connect**.
2. It builds and deploys within a minute or two. Cloudflare reads `wrangler.toml` and creates the storage itself.
3. Worker → **Settings → Variables and Secrets**: add `DRIVENC_KEY` (Secret), `ADMIN_KEY` (Secret) and `VAPID_PRIVATE_JWK` (Secret: the private push key that matches `VAPID_PUBLIC` in the code).
4. Test: `https://imap-crash-tracker1.bradgamingyo.workers.dev/api/poll?key=<ADMIN_KEY>`.

Every push to `main` redeploys the worker automatically.

### 3. Web app
GitHub repo → **Settings → Pages** → Source: *Deploy from a branch*, branch `main`, folder `/docs` → Save.
The app is then at https://bradgamingyo.github.io/imap-crash-tracker/

### 4. Drivers
1. Open https://bradgamingyo.github.io/imap-crash-tracker/ and add it to the Home Screen (required on iPhone for alerts).
2. Open it from the icon, pick area and zone, tap **Continue**.
3. Tap **Turn on phone alerts** and allow notifications.
Changing zone later moves that phone's alerts to the new zone automatically.

## Things to know
- DriveNC only lists crashes NCDOT/SHP have entered, so there can be a few minutes' delay from the first 911 call. Scanner audio (phase 2) closes that gap for unencrypted local channels; most NC SHP talkgroups on VIPER are encrypted.
- `/api/crashes` shows each crash's mile marker and where it came from (`mpFrom`: `sign` or `text`) so you can spot-check matches.
- After editing `docs/routes.js` or `worker/src/index.js`, rebuild the paste-in file (or ask Claude to).
- Route sheet line "I-40 MM 163 to 270" was copied as written; fix it in `routes.js` if it's a typo. I-485 "MM 67–23" is treated as wrapping past MM 0.

## Scanner feed (Broadcastify Calls)

The worker reads fire/EMS dispatch calls from the Broadcastify Calls API (metered, prepaid), transcribes them with Cloudflare Workers AI (Whisper) and keeps only crashes / disabled vehicles / debris on our roads. Audio is not stored.

- Channels: `BCFY_GROUPS` in `worker/src/index.js` (Forsyth Fire Alarm + Fire COMM "Firecom", and NC Highway Patrol Troop E District 4 — pages are linked with the location call that follows). No police.
- Hours: weekdays 5:30 AM–9:30 PM Eastern (`BCFY_HOURS`). Daily hard stop: `BCFY_DAILY_MAX` calls.
- Secrets: `BCFY_KID`, `BCFY_ISS`, `BCFY_SECRET` (from the bcfy.io developer portal).
- Reports show as "📻 Scanner – unconfirmed" and drop off after 45 minutes.

## Recorded alarm voice

Alarms announce what happened and where using short clips recorded on `record.html`
(e.g. https://bradgamingyo.github.io/imap-crash-tracker/record.html). The clip list is in `docs/voice.js`.
Saving needs the `ADMIN_KEY` secret. Missing clips fall back to the phone's built-in voice.
