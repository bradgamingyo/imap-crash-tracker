"""Runs today's earlier IMAP clips (already done by Whisper) through NeMo and writes compare.txt."""
import json, os, sys, time
import asr_agent as A
import requests
d = sys.argv[1] if len(sys.argv) > 1 else ""
m = A.load_model()
base, key = A.CFG["server"].rstrip("/"), A.CFG["key"]
jobs = requests.get(f"{base}/api/asr-bench", params={"key": key, "n": 120, **({"d": d} if d else {})}, timeout=30).json()
rows = []
for j in jobs:
    try:
        a = A.decode(requests.get(j["url"], timeout=20).content)
        t0 = time.time(); nemo = A.transcribe(m, a); ms = (time.time() - t0) * 1000
    except Exception as e:
        nemo, ms = f"ERROR {e!r}"[:120], 0
    rows.append({**j, "nemo": nemo, "ms": round(ms)})
    print(len(rows), "/", len(jobs), flush=True)
out = os.path.join(A.HERE, "compare.json")
json.dump(rows, open(out, "w", encoding="utf-8"), indent=1)
with open(os.path.join(A.HERE, "compare.txt"), "w", encoding="utf-8") as f:
    for r in rows:
        f.write(f"{time.strftime('%H:%M:%S', time.localtime(r['at']))} {r['dur']}s {r['status']} u={'/'.join(r.get('units') or [])}\n  WHISPER: {r['whisper']}\n  NEMO:    {r['nemo']}\n\n")
print("done")
