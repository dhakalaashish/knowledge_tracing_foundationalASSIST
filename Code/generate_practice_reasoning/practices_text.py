"""The practices as the hand-labeling app shows them, read from labeling_app/practices.txt (the research team's text):
seven practices, each with a definition and descriptors per grade band, and the rules to break ties between practices.

The file is parsed with the same rules as labeling_app/build_practices.js, so the app and the v6 prompts (label_v6.py)
always use the same text. A problem's grade is that of its first skill code (as the app's cards), and each practice
shows the band that covers that grade (the nearest band, or both neighbours when equally near, when its bands leave the
grade out), as bandsFor in labeling_app/public/labeling.js.
"""

import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
PRACTICES_TXT = os.path.join(HERE, "..", "..", "labeling_app", "practices.txt")


def load(path=PRACTICES_TXT):
    """{"practices": [{name, abbr, definition, bands: [(heading, [descriptors], lowest, highest)]}], "ties": [...],
    "text": the file's text}."""
    with open(path, encoding="utf-8") as f:
        text = f.read()
    practices, ties, cur, band, in_ties = [], [], None, None, False
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if re.match(r"^Rules to break ties", line, re.I):
            in_ties = True
        elif in_ties:
            ties.append(re.sub(r"^\d+\.\s*|^[*•-]\s*", "", line))
        elif (m := re.match(r"^(.+?) \(([A-Z])\)$", line)):
            cur = {"name": m.group(1), "abbr": m.group(2), "definition": "", "bands": []}
            practices.append(cur)
        elif (m := re.match(r"^Definition:\s*(.*)$", line)):
            cur["definition"] = m.group(1)
        elif line == "Descriptors:":
            continue
        elif (m := re.match(r"^Grade (\d+) (?:or|and) below:$", line, re.I)):
            band = (line[:-1], [], 0, int(m.group(1)))
            cur["bands"].append(band)
        elif (m := re.match(r"^Grade (\d+) to (\d+):$", line, re.I)):
            band = (line[:-1], [], int(m.group(1)), int(m.group(2)))
            cur["bands"].append(band)
        elif (m := re.match(r"^[*•-]\s+(.*)$", line)):
            band[1].append(m.group(1))
        else:
            raise ValueError(f"{path}: can't read this line: {line}")
    for p in practices:
        if not p["definition"] or len(p["bands"]) < 2 or any(not b[1] for b in p["bands"]):
            raise ValueError(f"{path}: incomplete practice {p['name']}")
    if not ties:
        raise ValueError(f"{path}: the rules to break ties are missing")
    abbrs = [p["abbr"] for p in practices]
    if len(set(abbrs)) != len(abbrs):
        raise ValueError(f"{path}: two practices share a letter: {abbrs}")
    return {"practices": practices, "ties": ties, "text": text}


def grade_of(code):
    """The grade of a skill code: 7.RP.A.3 -> 7, HS... -> 12, K... -> 0; None when there is no grade."""
    code = (code or "").strip()
    if not code or code == "none":
        return None
    if re.match(r"^HS", code, re.I):
        return 12
    if re.match(r"^K\b|^K\.", code, re.I):
        return 0
    m = re.match(r"^(\d+)", code)
    return int(m.group(1)) if m else None


def bands_for(practice, grade):
    """The bands of a practice to show for a grade: the one that covers it, or the nearest (both when equally near);
    every band when the grade is unknown."""
    if grade is None:
        return list(practice["bands"])
    dist = [b[2] - grade if grade < b[2] else grade - b[3] if grade > b[3] else 0 for b in practice["bands"]]
    best = min(dist)
    return [b for b, d in zip(practice["bands"], dist) if d == best]


def definitions_block(spec, grade):
    """The practices part of a v6 system prompt for a problem of this grade: the seven practices, each with its
    definition and the descriptors of its band(s) for the grade, then the rules to break ties. It names no grade or
    skill (the user prompt does), so all problems whose grades pick the same bands share one system prompt."""
    out = []
    names = [p["name"] for p in spec["practices"]]
    if grade is None:
        out.append(f"The {len(names)} practices, with the descriptors of every grade band:\n")
    else:
        out.append(f"The {len(names)} practices, each with the descriptors of its grade band for the item's grade "
                   f"(the band is named before its descriptors):\n")
    for p in spec["practices"]:
        out.append(f"{p['name']} ({p['abbr']})")
        out.append(f"Definition: {p['definition']}")
        for heading, descriptors, _, _ in bands_for(p, grade):
            out.append(f"Descriptors ({heading}):")
            out.extend(f"    - {d}" for d in descriptors)
        out.append("")
    out.append("Rules to break ties between practices:")
    out.extend(f"{i}. {r}" for i, r in enumerate(spec["ties"], 1))
    return "\n".join(out) + "\n"


def band_key(spec, grade):
    """Problems with the same band choice for every practice share a system prompt: this names that choice."""
    return " | ".join(f"{p['abbr']}: " + ", ".join(b[0] for b in bands_for(p, grade)) for p in spec["practices"])
