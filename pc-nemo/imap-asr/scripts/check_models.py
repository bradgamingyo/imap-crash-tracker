"""Phase 2: download the FastConformer CTC checkpoints, keep untouched copies, and document what they are."""
import os, shutil, sys, time, json
sys.path.insert(0, os.path.dirname(__file__))
from common import CFG, P, ensure
import torch
import nemo, nemo.collections.asr as nemo_asr
from omegaconf import OmegaConf
ensure("models", "pretrained"); ensure("models", "configs"); ensure("reports")
lines = [f"# Model inspection ({time.strftime('%Y-%m-%d %H:%M')})", "", f"NeMo {nemo.__version__}, torch {torch.__version__}, CUDA available: {torch.cuda.is_available()}", ""]
for name in [CFG["base_model"], CFG["xlarge_model"]]:
    short = name.split("/")[-1]
    try:
        m = nemo_asr.models.ASRModel.from_pretrained(name, map_location="cpu")
    except Exception as e:
        lines += [f"## {short}", f"FAILED to load: {e!r}", ""]; continue
    n = sum(p.numel() for p in m.parameters())
    enc = m.cfg.encoder
    dst = P("models", "pretrained", f"{short}.nemo")
    if not os.path.exists(dst): m.save_to(dst)   # untouched copy of the original
    OmegaConf.save(m.cfg, P("models", "configs", f"{short}.yaml"))
    tok = getattr(m, "tokenizer", None)
    est = n * 4 * 4 / 1e9   # fp32 weights + grads + 2 AdamW states
    lines += [f"## {short}", f"- class: {type(m).__name__}", f"- parameters: {n/1e6:.1f} M",
              f"- encoder: {enc.get('_target_','')} layers={enc.get('n_layers')} d_model={enc.get('d_model')} heads={enc.get('n_heads')} subsampling={enc.get('subsampling')}x{enc.get('subsampling_factor')}",
              f"- decoder: {m.cfg.decoder.get('_target_','')} vocab={m.cfg.decoder.get('vocabulary') and len(m.cfg.decoder.vocabulary) or m.cfg.decoder.get('num_classes')}",
              f"- tokenizer: {m.cfg.get('tokenizer',{}).get('type','?')} size={tok.vocab_size if tok else '?'}",
              f"- sample rate: {m.cfg.preprocessor.get('sample_rate')} Hz, features={m.cfg.preprocessor.get('features')}",
              f"- full fine-tune memory estimate (fp32 weights+grads+AdamW): ~{est:.1f} GB before activations",
              f"- saved: {dst}", ""]
    del m; torch.cuda.empty_cache()
lines += ["## Compared with the paper", "- Paper: NeMo FastConformer CTC 616M and 120M fine-tuned (dev WER 27.0 vs 27.7), AdamW wd 0.001, LR 2e-5/5e-5/1e-4, cosine with 5,000 warm-up steps, original tokenizer kept.",
          "- This PC: RTX 5060 Ti 8 GB. See memory estimates above against the 8 GB card."]
open(P("reports", "model_inspection.md"), "w", encoding="utf-8").write("\n".join(lines))
print("\n".join(lines))
