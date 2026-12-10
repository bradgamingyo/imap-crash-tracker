"""IMAP field extraction for scoring and for the API's digits view.
spoken_to_digits("three eighty seven triad ten eight at the one ninety one") -> "387 triad 10-8 at the 191"
fields(text) -> {"units": {...}, "codes": {...}, "roads": {...}, "mms": {...}, "dirs": {...}}"""
import json, os, re
from spoken import to_spoken
ONES = {w: i for i, w in enumerate("zero one two three four five six seven eight nine".split())}; ONES["oh"] = 0
TEENS = {w: 10 + i for i, w in enumerate("ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split())}
TENS = {w: 10 * (i + 2) for i, w in enumerate("twenty thirty forty fifty sixty seventy eighty ninety".split())}
NUMW = set(ONES) | set(TEENS) | set(TENS) | {"hundred"}
def _pieces(ws):
    out, i = [], 0
    while i < len(ws):
        w = ws[i]
        if w in TENS:
            n = TENS[w]
            if i + 1 < len(ws) and ws[i + 1] in ONES and ws[i + 1] not in ("oh", "zero"): n += ONES[ws[i + 1]]; i += 1
            out.append(str(n))
        elif w in TEENS: out.append(str(TEENS[w]))
        elif w == "hundred": out[-1:] = [str(int(out[-1]) * 100)] if out else ["100"]
        else: out.append(str(ONES[w]))
        i += 1
    # "one hundred" + "nine" → 109
    j = []
    for p in out:
        if j and j[-1].endswith("00") and len(j[-1]) == 3 and len(p) <= 2: j[-1] = str(int(j[-1]) + int(p))
        else: j.append(p)
    return j
def _group(pc):
    """Radio numbers come in pieces: "three"+"eighty seven" = 387, "one"+"oh"+"nine" = 109, plates digit by digit.
    Two unit numbers in a row stay separate ("three sixty two three eighty nine" -> "360 to 389")."""
    toks, i = [], 0
    while i < len(pc):
        p = pc[i]
        if len(p) == 1 and i + 1 < len(pc) and len(pc[i + 1]) == 2:
            toks.append(p + pc[i + 1]); i += 2
        elif len(p) == 1:
            j = i
            while j < len(pc) and len(pc[j]) == 1 and not (j + 1 < len(pc) and len(pc[j + 1]) == 2 and j > i): j += 1
            toks.append("".join(pc[i:j])); i = j
        else: toks.append(p); i += 1
    out = []
    for k, t in enumerate(toks):
        if t == "2" and out and len(out[-1]) == 3 and k + 1 < len(toks) and len(toks[k + 1]) == 3: out.append("to")
        else: out.append(t)
    return out
def spoken_to_digits(text):
    ws = to_spoken(text).split(); out, i = [], 0
    while i < len(ws):
        if ws[i] in NUMW and not (ws[i] in ("one", "oh") and (i + 1 >= len(ws) or ws[i + 1] not in NUMW)):
            j = i
            while j < len(ws) and ws[j] in NUMW: j += 1
            grp = ws[i:j]
            k = [n for n, w in enumerate(grp) if w == "ten" and n > 0 or (w == "ten" and n == 0)]
            segs, start = [], 0
            for n in k:
                if n > start: segs.append(grp[start:n])
                start = n
            segs.append(grp[start:])
            for sg in segs:
                if sg and sg[0] == "ten" and len(sg) > 1:
                    pc = _pieces(sg[1:]); out.append("10-" + pc[0])
                    if pc[1:]: out.append("".join(pc[1:]))
                elif sg: out.extend(_group(_pieces(sg)))
            i = j
        else: out.append(ws[i]); i += 1
    return " ".join(out)
VOCAB = json.load(open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "vocab", "imap_vocab.json")))
UNITS = set(VOCAB["units"])
ROADNUMS = {"40", "85", "285", "421", "52", "77", "74", "73", "277", "485", "540"}
def fields(text):
    d = spoken_to_digits(text)
    toks = d.split()
    f = {"units": set(), "codes": set(), "roads": set(), "mms": set(), "dirs": set()}
    for n, t in enumerate(toks):
        if re.fullmatch(r"10-\d{1,3}", t): f["codes"].add(t)
        elif t in UNITS: f["units"].add(t)
        if re.fullmatch(r"(north|south|east|west)(bound)?", t): f["dirs"].add(t[:5].rstrip("b"))
        if t in ROADNUMS and n + 1 < len(toks) and re.match(r"(north|south|east|west)", toks[n + 1]): f["roads"].add(t)
        if re.fullmatch(r"\d{1,3}", t):
            prev = " ".join(toks[max(0, n - 2):n])
            if re.search(r"(\bat the|\bat a|\bat|\bthe|marker|mile)$", prev) or (n + 2 < len(toks) and toks[n + 1] == "mile" and toks[n + 2] == "marker"):
                f["mms"].add(t)
    f["dirs"] = {x.replace("bound", "") for x in f["dirs"]}
    return f
if __name__ == "__main__":
    for x in ["three eighty seven triad ten eighty two forty eastbound at the one ninety one", "387, Triad. Show me 10-8.", "two eighty five south at the one hundred correction at the ninety eight", "p three sixty nine go ahead", "ten four"]:
        print(spoken_to_digits(x), {k: sorted(v) for k, v in fields(x).items() if v})
