"""Local transcript checking page (only on this PC: http://127.0.0.1:5077).
Play a clip, fix the draft, check the 'train as' spoken line, then mark it Checked / Can't make out / Skip.
Reviews are appended to data/reviews.jsonl (never overwritten); the newest review of a clip wins."""
import json, os, random, sys, time
sys.path.insert(0, os.path.dirname(__file__))
from common import P
from spoken import to_spoken
from flask import Flask, jsonify, request, send_file, abort
app = Flask(__name__)
CAT, REV = P("data", "catalog.jsonl"), P("data", "reviews.jsonl")
def load():
    cat = [json.loads(l) for l in open(CAT, encoding="utf-8") if l.strip()] if os.path.exists(CAT) else []
    rev = {}
    if os.path.exists(REV):
        for l in open(REV, encoding="utf-8"):
            if l.strip(): r = json.loads(l); rev[r["id"]] = r
    return cat, rev
@app.get("/")
def index(): return HTML
@app.get("/api/next")
def nxt():
    cat, rev = load()
    # Only the newest day's unchecked clips are offered (older ones are left alone, never deleted).
    days = sorted({c["day"] for c in cat if c.get("usable") and c["id"] not in rev})
    pool = [c for c in cat if c.get("usable") and c["id"] not in rev and days and c["day"] == days[-1]]
    random.seed(int(time.time() * 1000)); c = random.choice(pool) if pool else None
    return jsonify(item(c, cat), stats(cat, rev))
@app.get("/api/item/<cid>")
def get_item(cid):
    cat, rev = load(); c = next((x for x in cat if x["id"] == cid), None)
    if not c: abort(404)
    out = item(c, cat); out["review"] = rev.get(cid); return jsonify(out, stats(cat, rev))
def item(c, cat):
    if not c: return None
    i = next(k for k, x in enumerate(cat) if x["id"] == c["id"])
    ctx = lambda a, b: [{"id": x["id"], "t": time.strftime("%H:%M:%S", time.localtime(x["at"])), "draft": x.get("draft_text", "")} for x in cat[a:b] if x["day"] == c["day"]]
    return {**c, "time": time.strftime("%a %m/%d %H:%M:%S", time.localtime(c["at"])), "spoken": to_spoken(c.get("draft_text") or ""),
            "before": ctx(max(0, i - 3), i), "after": ctx(i + 1, i + 3)}
def stats(cat, rev):
    by = {c["id"]: c for c in cat}
    ok = [r for r in rev.values() if r["status"] == "checked"]
    days = sorted({c["day"] for c in cat})
    today = [c for c in cat if days and c["day"] == days[-1] and c.get("usable")]
    return {"day": days[-1] if days else "", "day_left": sum(1 for c in today if c["id"] not in rev), "day_total": len(today), "clips": len(cat), "usable": sum(1 for c in cat if c.get("usable")), "checked": len(ok),
            "checked_hours": round(sum(by.get(r["id"], {}).get("duration", 0) for r in ok) / 3600, 2),
            "unclear": sum(1 for r in rev.values() if r["status"] == "unclear"), "skipped": sum(1 for r in rev.values() if r["status"] == "skip")}
@app.get("/audio/<cid>")
def audio(cid):
    f = P("data", "wav", f"{os.path.basename(cid)}.wav")
    if not os.path.exists(f): abort(404)
    return send_file(f, mimetype="audio/wav")
@app.post("/api/save")
def save():
    b = request.get_json(force=True)
    if b.get("status") not in ("checked", "unclear", "skip"): abort(400)
    r = {"id": b["id"], "status": b["status"], "text": (b.get("text") or "").strip(), "spoken": to_spoken(b.get("spoken") or "") if b.get("spoken") else to_spoken(b.get("text") or ""),
         "uncertain": "[" in (b.get("text") or ""), "reviewer": "Jacob", "at": int(time.time()), "source": "manual review"}
    if r["status"] == "checked" and not r["spoken"]: r["status"] = "unclear"
    with open(REV, "a", encoding="utf-8") as f: f.write(json.dumps(r) + "\n")
    return jsonify(ok=True)
@app.post("/api/spoken")
def spoken(): return jsonify(spoken=to_spoken(request.get_json(force=True).get("text", "")))
HTML = r"""<!doctype html><html><head><meta charset=utf-8><title>IMAP transcript check</title><style>
body{font:15px system-ui,sans-serif;background:#111;color:#eee;max-width:900px;margin:20px auto;padding:0 12px}
.box{background:#1c1c1c;border:1px solid #333;border-radius:8px;padding:12px;margin:10px 0}
textarea{width:100%;font:17px system-ui;background:#000;color:#fff;border:1px solid #555;border-radius:6px;padding:8px;box-sizing:border-box}
#spoken{font:14px monospace;color:#9cf}button{font:15px system-ui;padding:8px 14px;margin:4px 4px 0 0;border-radius:6px;border:0;cursor:pointer}
.ok{background:#2e7d32;color:#fff}.unc{background:#8d6e00;color:#fff}.sk{background:#444;color:#eee}.mut{color:#999;font-size:13px}
.ctx div{color:#aaa;font-size:13px;margin:2px 0}.ctx b{color:#ccc}audio{width:100%}kbd{background:#333;border-radius:3px;padding:0 4px}
</style></head><body>
<h2>IMAP transcript check</h2>
<div id=stats class=mut></div>
<div class=box><div id=meta class=mut></div><audio id=au controls></audio>
<div class=mut>Speed: <button class=sk onclick="au.playbackRate=0.75">0.75×</button><button class=sk onclick="au.playbackRate=1">1×</button> &nbsp; <kbd>Ctrl</kbd>+<kbd>Space</kbd> replay</div></div>
<div class="box ctx" id=before></div>
<div class=box><div class=mut>What was said (the draft is from Whisper — <b>unverified</b>). Write numbers as usual: 387, 10-8, at the 191. Put words you're unsure of in [brackets].</div>
<textarea id=tx rows=3></textarea>
<div class=mut style="margin-top:8px">Train as (spoken words — fix it if they said it differently, e.g. "three eight seven"):</div>
<textarea id=spoken rows=2></textarea>
<button class=ok onclick="save('checked')">Checked ✔ <span class=mut>(Ctrl+Enter)</span></button>
<button class=unc onclick="save('unclear')">Can't make it out</button>
<button class=sk onclick="save('skip')">Skip</button></div>
<div class="box ctx" id=after></div>
<script>
let cur=null, spokenEdited=false;
const $=id=>document.getElementById(id);
async function load(){const [it,st]=await (await fetch('/api/next')).json();show(it,st)}
function show(it,st){
 $('stats').textContent=`${st.day}: ${st.day_left} of ${st.day_total} left to check · Checked ${st.checked} clips (${st.checked_hours} h) · can't make out ${st.unclear} · skipped ${st.skipped} · ${st.usable} usable clips collected `;
 cur=it; if(!it){$('meta').textContent='Nothing left to check. Run collect.bat for new clips.';return}
 $('meta').textContent=`${it.time} · ${it.duration}s · radio ${it.rid||'?'} · app said: ${it.app_status}${it.app_cad?' #'+it.app_cad:''}`;
 $('au').src='/audio/'+it.id; $('au').play().catch(()=>{});
 $('tx').value=it.draft_text||''; $('spoken').value=it.spoken; spokenEdited=false;
 $('before').innerHTML='<div class=mut>Before:</div>'+it.before.map(x=>`<div><b>${x.t}</b> ${esc(x.draft)}</div>`).join('');
 $('after').innerHTML='<div class=mut>After:</div>'+it.after.map(x=>`<div><b>${x.t}</b> ${esc(x.draft)}</div>`).join('');
 $('tx').focus();
}
const esc=s=>(s||'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
$('tx').addEventListener('input',async()=>{if(spokenEdited)return;const r=await (await fetch('/api/spoken',{method:'POST',body:JSON.stringify({text:$('tx').value})})).json();$('spoken').value=r.spoken});
$('spoken').addEventListener('input',()=>spokenEdited=true);
async function save(status){if(!cur)return;await fetch('/api/save',{method:'POST',body:JSON.stringify({id:cur.id,status,text:$('tx').value,spoken:$('spoken').value})});load()}
document.addEventListener('keydown',e=>{if(e.ctrlKey&&e.key==='Enter'){e.preventDefault();save('checked')} if(e.ctrlKey&&e.code==='Space'){e.preventDefault();au.currentTime=0;au.play()}});
load();
</script></body></html>"""
if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5077)
