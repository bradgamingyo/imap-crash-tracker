"""Phase 3a: save every IMAP transmission the app heard (last 7 days are available on the server).
- Original audio is saved as downloaded and never modified: data/raw/<day>/<id>.<ext>
- A 16 kHz mono WAV copy for the model: data/wav/<id>.wav
- data/catalog.jsonl: one line per clip. The app's Whisper text is kept as a DRAFT ONLY (verified=false).
- Duplicates (same id or identical audio bytes) are skipped; unreadable audio is marked unusable."""
import datetime as dt, hashlib, io, json, os, sys, time
sys.path.insert(0, os.path.dirname(__file__))
from common import CFG, P, ensure
import requests, av, numpy as np, soundfile as sf
ensure("data", "wav"); ensure("reports")
cat_path = P("data", "catalog.jsonl")
cat = {}
if os.path.exists(cat_path):
    for ln in open(cat_path, encoding="utf-8"):
        if ln.strip(): r = json.loads(ln); cat[r["id"]] = r
hashes = {r.get("sha1"): r["id"] for r in cat.values() if r.get("sha1")}
def to_wav(data, dst):
    out = []
    with av.open(io.BytesIO(data)) as c:
        rs = av.AudioResampler(format="s16", layout="mono", rate=16000)
        for fr in c.decode(audio=0):
            for r in rs.resample(fr): out.append(r.to_ndarray().reshape(-1))
        for r in rs.resample(None): out.append(r.to_ndarray().reshape(-1))
    a = np.concatenate(out) if out else np.zeros(0, np.int16)
    sf.write(dst, a, 16000, subtype="PCM_16")
    return len(a) / 16000, float(np.sqrt(np.mean((a.astype(np.float32) / 32768) ** 2))) if len(a) else 0.0
s = requests.Session()
stats = {"new": 0, "dupe": 0, "bad": 0, "seen": 0}
today = dt.date.today()
for back in range(0, 8):
    day = (today - dt.timedelta(days=back)).isoformat()
    try: rows = s.get(f"{CFG['server']}/api/asr-export", params={"key": CFG["key"], "d": day}, timeout=60).json()
    except Exception as e: print("export failed", day, e); continue
    if not rows: continue
    rawdir = ensure("data", "raw", day)
    for r in rows:
        stats["seen"] += 1
        if r["id"] in cat: continue
        ext = os.path.splitext(r["url"].split("?")[0])[1] or ".audio"
        raw = os.path.join(rawdir, f"{r['id']}{ext}")
        try:
            if os.path.exists(raw): data = open(raw, "rb").read()
            else:
                data = s.get(r["url"], timeout=30).content
                with open(raw, "wb") as f: f.write(data)
        except Exception as e:
            print("download failed", r["id"], e); continue
        h = hashlib.sha1(data).hexdigest()
        rec = {"id": r["id"], "day": day, "at": r["at"], "raw": os.path.relpath(raw, P()), "sha1": h, "app_status": r["status"],
               "rid": r["rid"], "app_units": r["units"], "app_road": r["road"], "app_dir": r["dir"], "app_mp": r["mp"], "app_cad": r["cad"],
               "draft_text": r["whisper"], "draft_source": f"app {r['eng']} (UNVERIFIED)", "verified": False, "verified_text": None, "usable": True}
        if h in hashes:
            rec.update(usable=False, reason=f"duplicate audio of {hashes[h]}"); stats["dupe"] += 1
        else:
            try:
                dur, rms = to_wav(data, P("data", "wav", f"{r['id']}.wav"))
                rec.update(wav=os.path.relpath(P("data", "wav", f"{r['id']}.wav"), P()), duration=round(dur, 2), rms=round(rms, 4))
                if dur < 0.3 or rms < 1e-4: rec.update(usable=False, reason="too short or silent")
                hashes[h] = r["id"]; stats["new"] += 1
            except Exception as e:
                rec.update(usable=False, reason=f"unreadable audio: {e!r}"[:200]); stats["bad"] += 1
        cat[r["id"]] = rec
with open(cat_path + ".tmp", "w", encoding="utf-8") as f:
    for r in sorted(cat.values(), key=lambda x: x["at"]): f.write(json.dumps(r) + "\n")
os.replace(cat_path + ".tmp", cat_path)
use = [r for r in cat.values() if r.get("usable")]
hours = sum(r.get("duration", 0) for r in use) / 3600
days = sorted({r["day"] for r in cat.values()})
rep = (f"Collected {time.strftime('%Y-%m-%d %H:%M')}: this run new={stats['new']} duplicates={stats['dupe']} unreadable={stats['bad']}\n"
       f"Catalog: {len(cat)} clips, {len(use)} usable, {hours:.2f} hours of usable audio, days {days[0] if days else '-'} to {days[-1] if days else '-'}\n"
       f"Verified transcripts: {sum(1 for r in cat.values() if r.get('verified'))}\n")
open(P("reports", "collect_report.txt"), "w").write(rep); print(rep)
