"""Gemma shadow agent (IMAP Crash Tracker).
Asks the app's worker for new IMAP transmissions, reads each with Gemma 4 E4B (local Ollama, tuned prompt v2)
and sends the readings back in batches. SHADOW MODE: the app only stores them for the supervisor comparison page;
nothing live (CAD, unit status, alerts) uses them. Key: the same one the NeMo transcriber uses."""
import json, os, time, traceback
import requests
HERE = os.path.dirname(os.path.abspath(__file__))
API = "https://imap-crash-tracker1.bradgamingyo.workers.dev"
OLLAMA = "http://127.0.0.1:11434"
MODEL = "gemma4:e4b"
KEY = json.load(open(os.path.expanduser(r"~\Documents\IMAP NeMo\config.json"), encoding="utf-8"))["key"]
PROMPT = open(os.path.join(HERE, "gemma_prompt_v2.txt"), encoding="utf-8").read()
BATCH_SEC, BATCH_MAX = 300, 40      # one upload every 5 minutes (keeps the app's storage writes low)
LOG = os.path.join(HERE, "gemma_agent_log.txt")

def log(*a):
    line = time.strftime("%Y-%m-%d %H:%M:%S ") + " ".join(map(str, a))
    with open(LOG, "a", encoding="utf-8") as f: f.write(line + "\n")
    print(line)

def read(job):
    user = json.dumps({"earlier_transmissions_for_who_is_talking_only": job.get("before", []), "transmission": {"text": job["text"]}})
    body = {"model": MODEL, "stream": False, "format": "json", "keep_alive": -1, "options": {"temperature": 0, "num_ctx": 4096},
            "messages": [{"role": "system", "content": PROMPT}, {"role": "user", "content": user}]}
    t = time.time()
    try:
        out = json.loads(requests.post(f"{OLLAMA}/api/chat", json=body, timeout=120).json()["message"]["content"])
        if isinstance(out.get("items"), list) and out["items"]: out = out["items"][0]
        return {"id": job["id"], "g": out, "ms": (time.time() - t) * 1000}
    except Exception as e:
        return {"id": job["id"], "err": repr(e)[:150], "ms": (time.time() - t) * 1000}

def send(batch):
    for _ in range(3):
        try:
            r = requests.post(f"{API}/api/gemma-result", json={"key": KEY, "model": MODEL, "items": batch}, timeout=60)
            if r.ok: log(f"sent {len(batch)} readings ({r.json().get('stored')} stored today)"); return True
            log("send failed", r.status_code, r.text[:200])
        except Exception as e:
            log("send error", repr(e)[:150])
        time.sleep(20)
    return False

def main():
    log("Gemma shadow agent started")
    batch, last_send = [], time.time()
    while True:
        try:
            pend = ",".join(x["id"] for x in batch)
            j = requests.get(f"{API}/api/gemma-jobs", params={"key": KEY, "pending": pend}, timeout=30).json()
            for job in j.get("jobs", []):
                batch.append(read(job))
            if batch and (time.time() - last_send > BATCH_SEC or len(batch) >= BATCH_MAX):
                if send(batch): batch = []
                last_send = time.time()
            time.sleep(j.get("sleep", 10) if not j.get("jobs") else 0.5)
        except Exception:
            log("loop error", traceback.format_exc()[-300:]); time.sleep(30)

if __name__ == "__main__":
    main()
