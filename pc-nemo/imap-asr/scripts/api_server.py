"""Phase 7: local transcription service (http://127.0.0.1:5078, this PC only).
POST /transcribe  — multipart files (field "files", several allowed) or JSON {"paths": [...], "urls": [...], "context": ["Triad","10-8","387"]}
Returns per recording: text (spoken words), digits (387 / 10-8 / I-40 style), confidence (0-1, mean of the best-token
probability over speech frames), and errors per file. "context" words are boosted when
pyctcdecode is installed (otherwise ignored, and the response says so). GET /health shows which model is loaded."""
import io, os, sys, tempfile, traceback
sys.path.insert(0, os.path.dirname(__file__))
from common import CFG, P
from fields import spoken_to_digits
import numpy as np, torch, requests, av
from flask import Flask, jsonify, request
import nemo.collections.asr as nemo_asr
MODEL = os.environ.get("IMAP_ASR_MODEL") or (P("models", "finetuned", "latest.nemo") if os.path.exists(P("models", "finetuned", "latest.nemo")) else P("models", "pretrained", CFG["base_model"].split("/")[-1] + ".nemo"))
m = nemo_asr.models.ASRModel.restore_from(MODEL, map_location="cuda" if torch.cuda.is_available() else "cpu").eval()
vocab = m.tokenizer.vocab if hasattr(m.tokenizer, "vocab") else [m.tokenizer.ids_to_tokens([i])[0] for i in range(m.tokenizer.vocab_size)]
try:
    from pyctcdecode import build_ctcdecoder
    HAVE_PB = True
except Exception: HAVE_PB = False
app = Flask(__name__)
def decode_audio(data):
    out = []
    with av.open(io.BytesIO(data)) as c:
        rs = av.AudioResampler(format="flt", layout="mono", rate=16000)
        for fr in c.decode(audio=0):
            for r in rs.resample(fr): out.append(r.to_ndarray().reshape(-1))
        for r in rs.resample(None): out.append(r.to_ndarray().reshape(-1))
    if not out: raise ValueError("no audio in file")
    return np.concatenate(out).astype(np.float32)
@torch.inference_mode()
def run(audio, context):
    sig = torch.tensor(audio, device=m.device)[None]; ln = torch.tensor([sig.shape[1]], device=m.device)
    logp, enc_len, greedy = m.forward(input_signal=sig, input_signal_length=ln)
    lp = logp[0, :enc_len[0]].float().cpu()
    probs = lp.exp(); best = probs.max(-1)
    blank = lp.shape[-1] - 1
    speech = best.indices != blank
    conf = float(best.values[speech].mean()) if speech.any() else 0.0
    note = None
    if context and HAVE_PB:
        labels = [("▁" + t[1:]) if t.startswith("▁") else t for t in vocab] + [""]
        dec = build_ctcdecoder(labels)
        text = dec.decode(lp.numpy(), hotwords=[c.lower() for c in context], hotword_weight=8.0)
    else:
        ids = best.indices.tolist(); toks, prev = [], None
        for i in ids:
            if i != prev and i != blank: toks.append(i)
            prev = i
        text = m.tokenizer.ids_to_text(toks)
        if context: note = "context ignored: pyctcdecode not installed"
    return {"text": text.strip(), "digits": spoken_to_digits(text), "confidence": round(conf, 3), "note": note}
@app.get("/health")
def health(): return jsonify(model=os.path.basename(MODEL), device=str(m.device), context_boosting=HAVE_PB)
@app.post("/transcribe")
def transcribe():
    items, results = [], []
    ctx = request.form.getlist("context") or ((request.get_json(silent=True) or {}).get("context") or [])
    for f in request.files.getlist("files"): items.append((f.filename, f.read()))
    body = request.get_json(silent=True) or {}
    for p in body.get("paths", []):
        try: items.append((p, open(p, "rb").read()))
        except Exception as e: results.append({"file": p, "error": f"can't read file: {e}"})
    for u in body.get("urls", []):
        try: items.append((u, requests.get(u, timeout=20).content))
        except Exception as e: results.append({"file": u, "error": f"download failed: {e}"})
    if not items and not results: return jsonify(error="send audio as multipart 'files', or JSON {'paths': [...]} / {'urls': [...]}"), 400
    for name, data in items:
        try: results.append({"file": name, **run(decode_audio(data), ctx)})
        except Exception as e: results.append({"file": name, "error": f"{type(e).__name__}: {e}"})
    return jsonify(model=os.path.basename(MODEL), results=results)
if __name__ == "__main__":
    print("IMAP ASR service on http://127.0.0.1:5078 using", MODEL)
    app.run(host="127.0.0.1", port=5078, threaded=False)
