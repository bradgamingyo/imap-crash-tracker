"""IMAP Crash Tracker - NVIDIA NeMo transcriber.
Runs on this PC: asks the app's server for new IMAP radio clips, transcribes them on the
graphics card with NVIDIA Parakeet (NeMo), and sends the text back. If this PC is off,
the app goes back to Whisper by itself."""
import json, os, sys, time, traceback
HERE = os.path.dirname(os.path.abspath(__file__))
CFG = json.load(open(os.path.join(HERE, "config.json")))
LOG = os.path.join(HERE, "agent_log.txt")
# Model and caches live on drive G: (drive C: is nearly full).
BIG = CFG.get("big_dir", r"G:\IMAP NeMo")
for k, sub in (("HF_HOME", "hf"), ("NEMO_CACHE_DIR", "nemo"), ("TORCH_HOME", "torch"), ("TMP", "tmp"), ("TEMP", "tmp")):
    os.environ[k] = os.path.join(BIG, sub)   # temp too: NeMo unpacks the 2 GB model into temp, and C: is full
os.makedirs(os.path.join(BIG, "tmp"), exist_ok=True)
import tempfile; tempfile.tempdir = os.path.join(BIG, "tmp")

def log(*a):
    line = time.strftime("%Y-%m-%d %H:%M:%S ") + " ".join(str(x) for x in a)
    try:
        if os.path.exists(LOG) and os.path.getsize(LOG) > 3_000_000:
            os.replace(LOG, LOG + ".old")
        with open(LOG, "a", encoding="utf-8") as f: f.write(line + "\n")
    except Exception: pass
    try: print(line, flush=True)
    except Exception: pass

import numpy as np, requests, av, torch

def decode(data: bytes) -> np.ndarray:
    """Any audio (m4a/mp3/wav) -> 16 kHz mono float32."""
    import io
    out = []
    with av.open(io.BytesIO(data)) as c:
        rs = av.AudioResampler(format="flt", layout="mono", rate=16000)
        for fr in c.decode(audio=0):
            for r in rs.resample(fr): out.append(r.to_ndarray().reshape(-1))
        for r in rs.resample(None): out.append(r.to_ndarray().reshape(-1))
    a = np.concatenate(out).astype(np.float32) if out else np.zeros(1600, np.float32)
    return a

def load_model():
    import logging
    logging.getLogger("nemo_logger").setLevel(logging.ERROR)
    import nemo.collections.asr as nemo_asr
    m = nemo_asr.models.ASRModel.from_pretrained(CFG["model"])
    if torch.cuda.is_available(): m = m.cuda()
    m.eval()
    return m

def to_text(out):
    if isinstance(out, tuple): out = out[0]
    r = out[0]
    if isinstance(r, list): r = r[0]
    return (getattr(r, "text", r) or "").strip()

def transcribe(m, audio):
    with torch.inference_mode():
        return to_text(m.transcribe([audio], batch_size=1, verbose=False))

def main():
    gpu = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "CPU only"
    log("starting, GPU:", gpu, "model:", CFG["model"])
    m = load_model()
    if len(sys.argv) > 2 and sys.argv[1] == "--test":
        for p in sys.argv[2:]:
            t0 = time.time(); a = decode(open(p, "rb").read())
            log("TEST", os.path.basename(p), f"{len(a)/16000:.1f}s", f"{(time.time()-t0)*1000:.0f}ms decode")
            t0 = time.time(); txt = transcribe(m, a)
            log("TEST result", f"{(time.time()-t0)*1000:.0f}ms:", txt)
        return
    base, key = CFG["server"].rstrip("/"), CFG["key"]
    s = requests.Session()
    done, fails = set(), 0
    log("ready, polling", base)
    while True:
        try:
            r = s.get(f"{base}/api/asr-jobs", params={"key": key, "model": CFG["model"].split("/")[-1], "gpu": gpu[:60]}, timeout=15)
            if r.status_code == 403: log("server refused the key - check config.json"); time.sleep(300); continue
            j = r.json(); fails = 0
            for job in j.get("jobs", []):
                if job["id"] in done: continue
                t0 = time.time()
                try:
                    audio = decode(s.get(job["url"], timeout=20).content)
                    txt = transcribe(m, audio)
                except Exception as e:
                    log("clip failed", job["id"], repr(e)[:200]); txt = ""
                ms = (time.time() - t0) * 1000
                s.post(f"{base}/api/asr-result", json={"key": key, "id": job["id"], "text": txt, "ms": ms, "model": CFG["model"].split("/")[-1]}, timeout=15)
                done.add(job["id"])
                if len(done) > 2000: done = set(list(done)[-500:])
                log(f"{job['id']} {len(audio)/16000:.1f}s {ms:.0f}ms | {txt}")
            time.sleep(max(1, min(120, j.get("sleep", 3))))
        except Exception as e:
            fails += 1
            log("error:", repr(e)[:300])
            time.sleep(min(120, 5 * fails))

if __name__ == "__main__":
    try: main()
    except Exception:
        log("CRASHED:\n" + traceback.format_exc()); raise
