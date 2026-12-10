"""Turn a reviewer's readable transcript ("387, Triad. Show me 10-8 at the 191") into the spoken-word form the
model trains on ("three eighty seven triad show me ten eight at the one ninety one"). The reviewer sees and can
edit this before saving, so it always matches what was actually said."""
import re
ONES = "zero one two three four five six seven eight nine".split()
TEENS = "ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()
def two(n):
    n = int(n)
    if n < 10: return ONES[n]
    if n < 20: return TEENS[n - 10]
    return TENS[n // 10] + ("" if n % 10 == 0 else " " + ONES[n % 10])
def num(s):
    s = s.lstrip("+")
    if len(s) == 1: return ONES[int(s)]
    if len(s) == 2: return ("oh " + ONES[int(s[1])]) if s[0] == "0" else two(s)
    if len(s) == 3:
        if s.endswith("00"): return ONES[int(s[0])] + " hundred"
        return ONES[int(s[0])] + " " + ("oh " + ONES[int(s[2])] if s[1] == "0" else two(s[1:]))
    return " ".join(ONES[int(c)] for c in s)                                                 # plates, IDs: digit by digit
def to_spoken(text):
    t = text
    t = re.sub(r"\b10\s*-\s*(\d{1,3})\b", lambda m: "ten " + num(m.group(1)), t)          # 10-8, 10-82
    t = re.sub(r"\b(?:I|US|NC)\s*-\s*(\d+)\b", lambda m: num(m.group(1)), t)               # I-40 → forty (as usually said)
    t = re.sub(r"\bP\s*-\s*(\d{3})\b", lambda m: "p " + num(m.group(1)), t)
    t = re.sub(r"(\d+)\.(\d+)", lambda m: num(m.group(1)) + " point " + " ".join(ONES[int(c)] for c in m.group(2)), t)
    t = re.sub(r"\d+", lambda m: " " + num(m.group(0)) + " ", t)
    t = t.replace("&", " and ").replace("%", " percent ")
    t = re.sub(r"[^a-zA-Z' ]+", " ", t)            # model alphabet: letters, apostrophe, space
    return re.sub(r"\s+", " ", t).strip().lower()
if __name__ == "__main__":
    for x in ["387, Triad.", "Triad, P-371, go ahead.", "Show me 10-23, I-40 eastbound at the 191.", "285 south at the 100", "North Carolina 10-28, Lincoln David Young 9615", "at the 109", "1769", "Signal 4"]:
        print(x, "->", to_spoken(x))
