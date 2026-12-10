"""Phase 5: fine-tune FastConformer CTC Large on checked IMAP transcripts (transfer learning, not from scratch).
Follows the paper: full fine-tune, AdamW (weight decay 0.001), cosine schedule with warm-up, original tokenizer.
Checkpoints + early stopping on dev WER; re-running resumes from the last checkpoint. The pretrained file is only read.
usage: train.py [--lr 5e-5] [--batch 16] [--accum 1] [--epochs 60] [--patience 8] [--smoke] [--name run1]"""
import argparse, json, os, sys, time
sys.path.insert(0, os.path.dirname(__file__))
from common import CFG, P, ensure
ap = argparse.ArgumentParser()
ap.add_argument("--lr", type=float, default=5e-5); ap.add_argument("--batch", type=int, default=8); ap.add_argument("--accum", type=int, default=2)
ap.add_argument("--epochs", type=int, default=60); ap.add_argument("--patience", type=int, default=8); ap.add_argument("--warmup", type=float, default=0.1)
ap.add_argument("--smoke", action="store_true"); ap.add_argument("--min_clips", type=int, default=100); ap.add_argument("--name", default=None); ap.add_argument("--max_dur", type=float, default=25.0)
a = ap.parse_args()
import torch, lightning.pytorch as pl
import nemo.collections.asr as nemo_asr
from omegaconf import OmegaConf, open_dict
from nemo.utils.exp_manager import exp_manager
torch.set_float32_matmul_precision("high")
man = P("manifests_smoke" if a.smoke else "manifests")
summ = json.load(open(os.path.join(man, "summary.json")))
if summ["train"]["clips"] < (20 if a.smoke else a.min_clips): sys.exit(f"Not enough checked clips to train yet: {summ}")
base = P("models", "pretrained", CFG["base_model"].split("/")[-1] + ".nemo")
name = a.name or ("SMOKE_" if a.smoke else "") + f"ctc_large_lr{a.lr:g}"
steps_per_epoch = max(1, summ["train"]["clips"] // (a.batch * a.accum))
max_steps = steps_per_epoch * a.epochs
settings = {**vars(a), "base": base, "manifests": man, "data": summ, "steps_per_epoch": steps_per_epoch, "max_steps": max_steps,
            "optimizer": "adamw wd=0.001 betas=(0.9,0.98)", "scheduler": f"CosineAnnealing warmup={int(max_steps*a.warmup)} min_lr=1e-6",
            "precision": "bf16-mixed", "started": time.strftime("%Y-%m-%d %H:%M:%S"), "gpu": torch.cuda.get_device_name(0)}
ensure("runs"); json.dump(settings, open(P("runs", f"{name}_settings.json"), "w"), indent=1)
print(json.dumps(settings, indent=1))
trainer = pl.Trainer(devices=1, accelerator="gpu", precision="bf16-mixed", max_epochs=a.epochs, accumulate_grad_batches=a.accum,
                     logger=False, enable_checkpointing=False, log_every_n_steps=10, val_check_interval=1.0, gradient_clip_val=1.0)
model = nemo_asr.models.ASRModel.restore_from(base, map_location="cpu")   # read-only use of the original
def ds(path, shuffle): return OmegaConf.create({"manifest_filepath": path, "sample_rate": 16000, "batch_size": a.batch, "shuffle": shuffle,
                                                "num_workers": 0, "pin_memory": True, "max_duration": a.max_dur, "min_duration": 0.2, "trim_silence": False, "use_lhotse": False})
with open_dict(model.cfg):
    model.cfg.train_ds = ds(os.path.join(man, "train.json"), True)
    model.cfg.validation_ds = ds(os.path.join(man, "dev.json"), False)
    model.cfg.test_ds = ds(os.path.join(man, "dev.json"), False)   # the test split is never loaded here
model.set_trainer(trainer)
model.setup_training_data(model.cfg.train_ds); model.setup_validation_data(model.cfg.validation_ds)
optim = OmegaConf.create({"name": "adamw", "lr": a.lr, "weight_decay": 1e-3, "betas": [0.9, 0.98],
                          "sched": {"name": "CosineAnnealing", "warmup_steps": int(max_steps * a.warmup), "min_lr": 1e-6, "max_steps": max_steps}})
with open_dict(model.cfg): model.cfg.optim = optim
model.setup_optimization(optim)
exp_manager(trainer, OmegaConf.create({"exp_dir": P("runs"), "name": name, "version": "v1", "use_datetime_version": False,
    "resume_if_exists": True, "resume_ignore_no_checkpoint": True, "create_tensorboard_logger": True,
    "create_checkpoint_callback": True, "checkpoint_callback_params": {"monitor": "val_wer", "mode": "min", "save_top_k": 3, "always_save_nemo": True, "save_best_model": True},
    "create_early_stopping_callback": True, "early_stopping_callback_params": {"monitor": "val_wer", "mode": "min", "patience": a.patience, "min_delta": 0.001, "verbose": True}}))
class Mem(pl.Callback):
    def on_train_epoch_end(self, tr, pm):
        print(f"GPU memory: peak {torch.cuda.max_memory_allocated()/1e9:.2f} GB allocated, {torch.cuda.max_memory_reserved()/1e9:.2f} GB reserved", flush=True)
trainer.callbacks.append(Mem())
trainer.fit(model)
out = ensure("models", "finetuned")
dst = os.path.join(out, f"{name}.nemo")
best = trainer.checkpoint_callback.best_model_path if trainer.checkpoint_callback else ""
best_nemo = P("runs", name, "v1", "checkpoints", f"{name}.nemo")   # exp_manager keeps the best-on-dev model here
import shutil
if os.path.exists(best_nemo): shutil.copyfile(best_nemo, dst)
else:
    if best and best.endswith(".ckpt"): model = type(model).load_from_checkpoint(best, map_location="cpu")
    model.save_to(dst)
if not a.smoke:
    shutil.copyfile(dst, os.path.join(out, "latest.nemo"))
print("saved", dst, "best checkpoint:", best)
