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

## Scanner intake (volunteer radio nodes)

Local hobbyists who already run SDRTrunk (or Trunk Recorder) for Broadcastify Calls can, **with their permission**, add this worker as a second upload target. Calls are transcribed with Cloudflare Workers AI (Whisper) and only highway crashes / disabled vehicles / debris on our roads are kept. Audio is not stored.

- Upload URL: `https://imap-crash-tracker1.bradgamingyo.workers.dev/api/call-upload` (Rdio Scanner format)
- Keys: Cloudflare secret `SCANNER_KEYS` = `nodeName:key,otherNode:key2` (one key per volunteer, so one can be turned off alone)
- SDRTrunk: Playlist Editor → Streaming → New → **Rdio Scanner**; Host = the URL above without `/api/call-upload`; API Key = their key; system ID any number; then tick only Fire/EMS dispatch talkgroups for that stream.
- Scanner reports show as "📻 Scanner – unconfirmed" and drop off after 45 minutes.
- Cost: Workers AI free allowance covers roughly 4 hours of audio a day; past that it's about $0.0005 per audio minute.
