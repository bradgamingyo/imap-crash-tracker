# IMAP Crash Tracker

Alerts IMAP drivers the moment a crash is reported on their route.

**Phase 1 (this code):** crashes come from NCDOT's DriveNC feed (the same TIMS data that SHP and NCDOT enter).
**Phase 2 (later):** add scanner traffic through the Broadcastify Calls API with speech-to-text.

## How it works

```
DriveNC feed ──every minute──▶ Cloudflare Worker ──▶ ntfy push to each matching route (phone alert)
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
3. Worker → **Settings → Variables and Secrets**: add `DRIVENC_KEY` (Secret), `ADMIN_KEY` (Secret), `NTFY_PREFIX` (Text).
4. Test: `https://imap-crash-tracker1.bradgamingyo.workers.dev/api/poll?key=<ADMIN_KEY>`.

Every push to `main` redeploys the worker automatically.

### 3. Web app
GitHub repo → **Settings → Pages** → Source: *Deploy from a branch*, branch `main`, folder `/docs` → Save.
The app is then at https://bradgamingyo.github.io/imap-crash-tracker/

### 4. Drivers
1. Open the site, enter name, pick area and route, tap **Start shift**.
2. Install the free **ntfy** app (iPhone/Android) and tap **Subscribe in ntfy** so alerts arrive with the phone locked.
3. Supervisors pick **Supervisor – every route in this area**.

## Things to know
- DriveNC only lists crashes NCDOT/SHP have entered, so there can be a few minutes' delay from the first 911 call. Scanner audio (phase 2) closes that gap for unencrypted local channels; most NC SHP talkgroups on VIPER are encrypted.
- ntfy.sh topics are public to anyone who knows the name – keep `NTFY_PREFIX` private, or run a private ntfy server and set `NTFY_SERVER` + `NTFY_TOKEN`.
- `/api/crashes` shows each crash's mile marker and where it came from (`mpFrom`: `sign` or `text`) so you can spot-check matches.
- After editing `docs/routes.js` or `worker/src/index.js`, rebuild the paste-in file (or ask Claude to).
- Route sheet line "I-40 MM 163 to 270" was copied as written; fix it in `routes.js` if it's a typo. I-485 "MM 67–23" is treated as wrapping past MM 0.
