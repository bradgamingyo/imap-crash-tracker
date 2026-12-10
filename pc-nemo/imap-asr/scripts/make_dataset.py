"""Phase 3b: build NeMo manifests from CHECKED transcripts only.
- Uses data/reviews.jsonl (status "checked", no [unsure] words). Whisper drafts are never used as labels.
- Clips are grouped into conversations (transmissions less than 90 s apart on the same day), and a whole
  conversation goes to one split, so related transmissions never leak between train/dev/test.
- Split assignment is sticky (data/splits.json): once a conversation is in test, it stays in test.
usage: make_dataset.py [--smoke]   (--smoke = pipeline test on UNVERIFIED drafts; output goes to manifests_smoke/ and must never be reported)"""
import hashlib, json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from common import P, ensure
from spoken import to_spoken
smoke = "--smoke" in sys.argv
cat = [json.loads(l) for l in open(P("data", "catalog.jsonl"), encoding="utf-8") if l.strip()]
rev = {}
if os.path.exists(P("data", "reviews.jsonl")):
    for l in open(P("data", "reviews.jsonl"), encoding="utf-8"):
        if l.strip(): r = json.loads(l); rev[r["id"]] = r
cat.sort(key=lambda c: c["at"])
# Clips locked out as the fresh test (fresh_test.py) are never used for training, dev or test.
_hp = P("data", "holdout_fresh.json")
HOLD = set(json.load(open(_hp))) if os.path.exists(_hp) else set()
conv, last, n = {}, None, 0
for c in cat:
    if not last or c["day"] != last["day"] or c["at"] - last["at"] > 90: n += 1
    conv[c["id"]] = f"{c['day']}#{n}"; last = c
sp_path = P("data", "splits.json")
splits = json.load(open(sp_path)) if os.path.exists(sp_path) else {}
def split_of(g):
    if g not in splits:
        h = int(hashlib.sha1(g.encode()).hexdigest(), 16) % 100
        splits[g] = "test" if h < 12 else "dev" if h < 24 else "train"
    return splits[g]
out = {"train": [], "dev": [], "test": []}
for c in cat:
    if not c.get("usable") or not c.get("wav") or c["id"] in HOLD: continue
    if smoke:
        text = to_spoken(c.get("draft_text") or "")
        if not text: continue
    else:
        r = rev.get(c["id"])
        if not r or r["status"] != "checked" or r.get("uncertain") or not r.get("spoken"): continue
        text = r["spoken"]
    s = split_of(conv[c["id"]])
    out[s].append({"audio_filepath": P(c["wav"]), "duration": c["duration"], "text": text, "id": c["id"], "group": conv[c["id"]]})
if not smoke: json.dump(splits, open(sp_path, "w"), indent=0)
d = ensure("manifests_smoke" if smoke else "manifests")
for k, rows in out.items():
    with open(os.path.join(d, f"{k}.json"), "w", encoding="utf-8") as f:
        for r in rows: f.write(json.dumps(r) + "\n")
ids = {k: {r["id"] for r in v} for k, v in out.items()}; grp = {k: {r["group"] for r in v} for k, v in out.items()}
assert not (ids["test"] & ids["train"]) and not (grp["test"] & grp["train"]) and not (grp["dev"] & grp["train"]), "leak between splits"
summary = {k: {"clips": len(v), "hours": round(sum(r["duration"] for r in v) / 3600, 3)} for k, v in out.items()}
print(("SMOKE TEST (unverified drafts) " if smoke else "") + json.dumps(summary))
json.dump(summary, open(os.path.join(d, "summary.json"), "w"), indent=1)
