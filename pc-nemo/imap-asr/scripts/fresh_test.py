"""Pick 50 checked clips that no model has ever trained on (the newest day's, recorded after round 4 was trained),
write them as a separate test (manifests/fresh50.json), and lock them out of all future training
(data/holdout_fresh.json). Your checked transcripts are kept; they're just never used to train."""
import json, os, random, sys
sys.path.insert(0, os.path.dirname(__file__))
from common import P
N = 50
cat = {json.loads(l)["id"]: json.loads(l) for l in open(P("data", "catalog.jsonl"), encoding="utf-8") if l.strip()}
rev = {}
for l in open(P("data", "reviews.jsonl"), encoding="utf-8"):
    if l.strip(): r = json.loads(l); rev[r["id"]] = r
used = set()
for k in ("train", "dev", "test"):
    f = P("manifests", f"{k}.json")
    if os.path.exists(f): used |= {json.loads(l)["id"] for l in open(f, encoding="utf-8") if l.strip()}
hold_path = P("data", "holdout_fresh.json")
hold = json.load(open(hold_path)) if os.path.exists(hold_path) else []
if not hold:
    newest = max(c["day"] for c in cat.values())
    pool = [i for i, r in rev.items() if r["status"] == "checked" and not r.get("uncertain") and r.get("spoken")
            and i in cat and cat[i].get("usable") and cat[i].get("wav") and i not in used and cat[i]["day"] == newest]
    random.Random(1210).shuffle(pool)
    hold = sorted(pool[:N]); json.dump(hold, open(hold_path, "w"), indent=0)
    print(f"picked {len(hold)} of {len(pool)} checked clips from {newest} that were never in training")
with open(P("manifests", "fresh50.json"), "w", encoding="utf-8") as f:
    for i in hold:
        c = cat[i]; f.write(json.dumps({"audio_filepath": P(c["wav"]), "duration": c["duration"], "text": rev[i]["spoken"], "id": i}) + "\n")
assert not (set(hold) & used), "a fresh clip was already used in training"
print("fresh test clips:", len(hold), "minutes:", round(sum(cat[i]["duration"] for i in hold) / 60, 1))
