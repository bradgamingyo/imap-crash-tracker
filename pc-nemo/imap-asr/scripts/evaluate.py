"""Phase 6: fair comparison on the SAME held-out test clips (manifests/test.json, checked transcripts only).
Models: original NeMo, fine-tuned NeMo, Whisper large-v3 and large-v3-turbo run locally on this PC (with and
without the app's IMAP prompt), and the app's own live text (Groq Whisper + prompt + second opinion + fixes).
All outputs are put into the same spoken-word form before scoring. Nothing is sent to any outside service.
usage: evaluate.py [--smoke] [--skip-whisper]"""
import csv, json, os, sys, time
sys.path.insert(0, os.path.dirname(__file__))
from common import CFG, P, ensure
from spoken import to_spoken
from fields import fields
import jiwer, torch
smoke = "--smoke" in sys.argv
man = next((sys.argv[i + 1] for i, x in enumerate(sys.argv) if x == "--manifest"), None) or P("manifests_smoke" if smoke else "manifests", "test.json")
if not os.path.isabs(man): man = P(man)
rows = [json.loads(l) for l in open(man, encoding="utf-8") if l.strip()]
if not rows: sys.exit("No test clips yet.")
cat = {json.loads(l)["id"]: json.loads(l) for l in open(P("data", "catalog.jsonl"), encoding="utf-8") if l.strip()}
paths, refs = [r["audio_filepath"] for r in rows], [r["text"] for r in rows]
hyps = {}
def nemo_run(label, path):
    import nemo.collections.asr as nemo_asr
    m = nemo_asr.models.ASRModel.restore_from(path, map_location="cuda").eval()
    with torch.inference_mode(): out = m.transcribe(paths, batch_size=8, verbose=False)
    if isinstance(out, tuple): out = out[0]
    hyps[label] = [getattr(o, "text", o) for o in out]; del m; torch.cuda.empty_cache()
pre = P("models", "pretrained", CFG["base_model"].split("/")[-1] + ".nemo")
nemo_run("NeMo FastConformer CTC Large (original)", pre)
ftdir = ensure("models", "finetuned")
ft = P("models", "finetuned", "latest.nemo") if not smoke else max([os.path.join(ftdir, f) for f in os.listdir(ftdir) if f.startswith("SMOKE")], key=os.path.getmtime, default=None)
if ft and os.path.exists(ft): nemo_run("NeMo CTC Large (fine-tuned on IMAP)", ft)
IMAP_PROMPT = ("387, Triad. Triad, 387, go ahead. Motorist has a 10-51, 10-17. I'm 10-8. P-368 to Triad. Triad, go ahead 368. "
  "10-82, I-285 southbound at the 96, left shoulder. Show me 10-23, I-40 eastbound at the 191. I-285 northbound at the 100 mile marker. Flat tire, no spare. Show me 10-24. "
  "North Carolina 10-28, Adam Boy Charles 1234, tan Honda Accord. I-85 northbound at the 87. 10-78, white Chevy S-10. 10-8, vehicle tagged. I'll be back 10-8. 10-4. Copy.")
if "--skip-whisper" not in sys.argv:
    from transformers import WhisperForConditionalGeneration, WhisperProcessor
    import soundfile as sf
    for mid, short in (("openai/whisper-large-v3", "large-v3"), ("openai/whisper-large-v3-turbo", "large-v3-turbo")):
        proc = WhisperProcessor.from_pretrained(mid); wm = WhisperForConditionalGeneration.from_pretrained(mid, torch_dtype=torch.float16).to("cuda").eval()
        pids = proc.get_prompt_ids(IMAP_PROMPT, return_tensors="pt").to("cuda")
        for use_prompt in (False, True):
            outs = []
            for p in paths:
                a, sr = sf.read(p, dtype="float32")
                feats = proc(a, sampling_rate=16000, return_tensors="pt").input_features.to("cuda", torch.float16)
                kw = {"language": "en", "task": "transcribe"}
                if use_prompt: kw["prompt_ids"] = pids
                with torch.inference_mode(): ids = wm.generate(feats, **kw)
                t = proc.batch_decode(ids, skip_special_tokens=True)[0]
                if use_prompt and IMAP_PROMPT[:30] in t: t = t.split("Copy.", 1)[-1]
                outs.append(t.strip())
            hyps[f"Whisper {short} (local{', IMAP prompt' if use_prompt else ''})"] = outs
        del wm; torch.cuda.empty_cache()
hyps["App today (Groq Whisper + prompt + fixes)"] = [cat.get(r["id"], {}).get("draft_text", "") for r in rows]
results, per = [], []
for label, hs in hyps.items():
    hn = [to_spoken(h) for h in hs]
    pairs = [(r, h) for r, h in zip(refs, hn)]
    o = jiwer.process_words([r for r, _ in pairs], [h if h else "<empty>" for _, h in pairs])
    cer = jiwer.cer([r for r, _ in pairs], [h if h else " " for _, h in pairs])
    fs = {k: [0, 0, 0] for k in ("units", "codes", "roads", "mms", "dirs")}   # [ref items, correct, inserted false]
    for r, h in pairs:
        fr, fh = fields(r), fields(h)
        for k in fs: fs[k][0] += len(fr[k]); fs[k][1] += len(fr[k] & fh[k]); fs[k][2] += len(fh[k] - fr[k])
    nref = sum(len(r.split()) for r in refs)
    results.append({"model": label, "WER": round(100 * o.wer, 1), "CER": round(100 * cer, 1), "substitutions": o.substitutions,
                    "missed_words": o.deletions, "inserted_words": o.insertions, "ref_words": nref,
                    **{f"{k}_acc": (round(100 * v[1] / v[0], 1) if v[0] else None) for k, v in fs.items()},
                    **{f"{k}_false": v[2] for k, v in fs.items()}, **{f"{k}_n": v[0] for k, v in fs.items()}})
    for r, h, row in zip(refs, hn, rows): per.append({"id": row["id"], "model": label, "ref": r, "hyp": h})
ensure("reports")
tag = next((sys.argv[i + 1] + "_" for i, x in enumerate(sys.argv) if x == "--tag"), "") or ("SMOKE_" if smoke else "")
with open(P("reports", f"{tag}comparison_per_clip.csv"), "w", newline="", encoding="utf-8") as f:
    w = csv.DictWriter(f, fieldnames=["id", "model", "ref", "hyp"]); w.writeheader(); w.writerows(per)
L = [f"# {'SMOKE TEST — unverified drafts, NOT a real result. ' if smoke else ''}IMAP speech recognition comparison",
     f"{time.strftime('%Y-%m-%d %H:%M')} · {len(rows)} held-out clips ({sum(r['duration'] for r in rows)/60:.1f} min), {sum(len(r.split()) for r in refs)} reference words",
     "Lower WER/CER is better. Field accuracy = share of the units / 10-codes / highways / mile markers / directions in the checked transcript that the model got exactly; 'false' = ones it made up.", "",
     "| Model | WER % | CER % | Missed words | Inserted words | Unit % | 10-code % | Highway % | Mile marker % | Direction % | False units | False codes |",
     "|---|---|---|---|---|---|---|---|---|---|---|---|"]
for r in sorted(results, key=lambda x: x["WER"]):
    L.append(f"| {r['model']} | {r['WER']} | {r['CER']} | {r['missed_words']} | {r['inserted_words']} | {r['units_acc']} | {r['codes_acc']} | {r['roads_acc']} | {r['mms_acc']} | {r['dirs_acc']} | {r['units_false']} | {r['codes_false']} |")
L += ["", f"Counts in the test set: units {results[0]['units_n']}, 10-codes {results[0]['codes_n']}, highways {results[0]['roads_n']}, mile markers {results[0]['mms_n']}, directions {results[0]['dirs_n']}.",
      "Small test sets swing a lot: treat differences of a few points as a tie."]
open(P("reports", f"{tag}comparison_report.md"), "w", encoding="utf-8").write("\n".join(L))
json.dump(results, open(P("reports", f"{tag}comparison_results.json"), "w"), indent=1)
print("\n".join(L))
