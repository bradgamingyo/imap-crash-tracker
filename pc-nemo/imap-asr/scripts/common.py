"""Shared paths/settings for the IMAP ASR project."""
import json, os
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CFG = json.load(open(os.path.join(ROOT, "config.json")))
for k, v in (("HF_HOME", os.path.join(ROOT, "models", "hf")), ("NEMO_CACHE_DIR", os.path.join(ROOT, "models", "nemo_cache")),
             ("TMP", r"G:\IMAP NeMo\tmp"), ("TEMP", r"G:\IMAP NeMo\tmp")):
    os.environ[k] = v
os.makedirs(r"G:\IMAP NeMo\tmp", exist_ok=True)
import tempfile; tempfile.tempdir = r"G:\IMAP NeMo\tmp"
P = lambda *a: os.path.join(ROOT, *a)
def ensure(*a):
    d = P(*a); os.makedirs(d, exist_ok=True); return d
