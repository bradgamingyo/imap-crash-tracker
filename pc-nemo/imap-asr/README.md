# IMAP speech recognition project

Goal: a speech-to-text model that understands IMAP radio better than Whisper large-v3, shown on held-out recordings.
Approach follows "Speech Recognition for Analysis of Police Radio Communication" (Srivastava et al., 2024): fine-tune an
NVIDIA NeMo FastConformer CTC model on real, manually transcribed radio transmissions.

## Folder layout (G:\IMAP NeMo\imap-asr)
| Path | What |
|---|---|
| `config.json` | server address + this PC's private key for the app (don't share) |
| `env\` | this project's own Python environment (the earlier `G:\IMAP NeMo\venv` is left alone) |
| `models\pretrained\` | untouched original checkpoints (CTC Large 116M, CTC XLarge 609M) |
| `models\configs\` | their training configs |
| `models\finetuned\` | fine-tuned models; `latest.nemo` = newest real (non-smoke) model |
| `data\raw\<day>\` | original audio exactly as downloaded — never modified or deleted |
| `data\wav\` | 16 kHz mono WAV copies for the model |
| `data\catalog.jsonl` | every clip: draft text from the app (**unverified**), radio ID, duplicates/unusable flags |
| `data\reviews.jsonl` | your checked transcripts (append-only; newest review of a clip wins) |
| `data\splits.json` | which conversation is train/dev/test (sticky; test never trains) |
| `manifests\` | NeMo manifests built only from checked transcripts |
| `vocab\imap_vocab.json` | units, radio IDs, roads, directions, 10-codes, phrases, common mishearings |
| `runs\` | training checkpoints, TensorBoard logs, settings per run |
| `reports\` | model inspection, collection report, comparison report |
| `logs\` | setup / training / evaluation logs |

## Day-to-day
1. **review.bat** — saves the newest clips (the server keeps only 7 days, so run it at least weekly), then opens the
   checking page at http://127.0.0.1:5077. Listen, fix the draft, check the "train as" line, press Ctrl+Enter.
   Put unsure words in [brackets] (those clips are not used). "Can't make it out" and "Skip" are recorded too.
2. **train.bat** — once there are ~1,500 checked clips. Builds the dataset and fine-tunes. Run again to resume.
   Options: `train.bat --lr 2e-5` (the paper tried 2e-5, 5e-5, 1e-4 and kept the best on dev).
3. **evaluate.bat** — compares original NeMo, fine-tuned NeMo, local Whisper large-v3 / turbo (with and without the
   IMAP prompt), and the app's live text on the same held-out test clips → `reports\comparison_report.md`.
4. **api.bat** — local transcription service on http://127.0.0.1:5078 (see below).

## Transcript rules (so labels match the audio)
- Write what was said, numbers as usual: `387, Triad. Show me 10-8 at the 191.`
- The "train as" line turns that into spoken words (`three eighty seven triad show me ten eight at the one ninety one`).
  If they said it differently ("three eight seven", "one nine one"), fix that line — it is what the model learns.
- Whisper's draft is only a starting point; a clip counts only after you press Checked.

## Local API
`POST http://127.0.0.1:5078/transcribe` with multipart `files` (one or more), or JSON
`{"paths": ["G:\\...\\clip.wav"], "urls": ["https://..."], "context": ["Triad", "10-8", "387"]}`.
Returns per file: `text` (spoken words), `digits` (387 / 10-8 form), `confidence` (0–1), or `error`.
`context` words are boosted only if `pyctcdecode` is installed (`env\Scripts\pip install pyctcdecode`); otherwise the reply says it was ignored.
`GET /health` shows the loaded model.

## Retraining with more recordings
Keep checking clips in review.bat, then run train.bat with a new name, e.g. `train.bat --name round2`. The test split
stays the same conversations forever, so results stay comparable. Re-run evaluate.bat and only switch the app if the
report shows the new model wins on WER **and** on unit / 10-code / mile-marker accuracy.

## Model choice
XLarge (609M) is the size closest to the paper's 616M model, but fully fine-tuning it needs ~9.7 GB for weights,
gradients and optimizer state alone, more than this PC's 8 GB RTX 5060 Ti. The paper's ~120M model scored nearly the
same after fine-tuning (dev WER 27.7 vs 27.0), so this project fine-tunes FastConformer CTC **Large (116M)**.
Differences from the paper: smaller model, much less data at first (~1.5 h vs 33 h), IMAP instead of Chicago police,
warm-up scaled to the data size (10% of steps instead of 5,000), bf16 mixed precision on one consumer GPU.
