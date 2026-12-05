#!/usr/bin/env python3
"""Build public/data.json from the caption files.

Reads captions/index.tsv (video id <TAB> title) and captions/<id>.*.vtt,
applies the name fixes in corrections.tsv, and writes public/data.json plus a
copy of corrections.tsv for the site. Changes nothing except name spellings.
"""
import glob
import hashlib
import html
import json
import os
import re
import shutil

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def p(*parts):
    return os.path.join(ROOT, *parts)


def meeting_date(title):
    m = re.search(r"(\d{1,2})[/_](\d{1,2})[/_](\d{2,4})", title)
    if m:
        y = int(m.group(3))
        y = y + 2000 if y < 100 else y
        return f"{y:04d}-{int(m.group(1)):02d}-{int(m.group(2)):02d}"
    m = re.search(r"(20\d\d)", title)
    return f"{m.group(1)}-02-01" if m else ""  # Deliberative Sessions fall in early February


def meeting_type(title):
    t = title.lower()
    if "deliberative" in t:
        return "Deliberative Session"
    if "joint" in t:
        return "Joint Meeting"
    if "hearing" in t:
        return "Public Hearing"
    if "budget" in t or "budcom" in t:
        return "Budget Committee"
    return "School Board"


def seconds(ts):
    h, m, s = ts.split(":")
    return int(h) * 3600 + int(m) * 60 + float(s)


def load_rules():
    rules = []
    for line in open(p("corrections.tsv"), encoding="utf-8"):
        if line.startswith("#") or "\t" not in line:
            continue
        wrong, right = line.rstrip("\n").split("\t", 1)
        pattern = re.escape(wrong).replace(r"\.", r"\.?").replace(r"\ ", r"[\s,.]+")
        rules.append((re.compile(r"(?<![\w'])" + pattern + r"(?![\w])"), right, wrong))
    rules.sort(key=lambda r: -len(r[2]))  # longest phrases first
    return rules


def parse_vtt(path):
    segs = []
    for block in re.split(r"\n\s*\n", open(path, encoding="utf-8").read()):
        m = re.search(r"(\d+:\d\d:\d\d\.\d+) --> (\d+:\d\d:\d\d\.\d+)[^\n]*\n(.*)", block, re.S)
        if not m:
            continue
        text = re.sub(r"<[^>]+>", "", m.group(3)).replace("\n", " ").strip()
        if text:
            segs.append([round(seconds(m.group(1))), html.unescape(text)])
    return segs


def main():
    rules = load_rules()
    meetings, missing, fixes = [], [], 0
    for line in open(p("captions", "index.tsv"), encoding="utf-8"):
        if "\t" not in line:
            continue
        vid, title = line.rstrip("\n").split("\t", 1)
        title = html.unescape(title)
        files = sorted(glob.glob(p("captions", f"{vid}.*.vtt")))
        if not files:
            missing.append({"id": vid, "title": title, "date": meeting_date(title)})
            continue
        # Prefer an uploaded English track over Vimeo's auto-generated one.
        f = next((x for x in files if "autogen" not in x), files[0])
        segs = parse_vtt(f)
        for s in segs:
            for rx, right, _ in rules:
                s[1], n = rx.subn(right, s[1])
                fixes += n
        meetings.append({"id": vid, "title": title, "date": meeting_date(title),
                         "type": meeting_type(title), "s": segs})
    meetings.sort(key=lambda m: m["date"], reverse=True)
    missing.sort(key=lambda m: m["date"], reverse=True)
    out = {"missing": missing, "meetings": meetings}
    with open(p("public", "data.json"), "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, separators=(",", ":"))
    shutil.copyfile(p("corrections.tsv"), p("public", "corrections.tsv"))
    n_chunks = write_chunks(meetings, rules)
    print(f"{len(meetings)} meetings with transcripts, {len(missing)} without, {fixes} name fixes, {n_chunks} passages")


def fix(text, rules):
    for rx, right, _ in rules:
        text = rx.sub(right, text)
    return text


def write_chunks(meetings, rules, max_seconds=150, max_words=330):
    """Split each meeting into passages of about 2.5 minutes for the question feature.

    Writes public/chunks/<id>.json and public/chunks/manifest.json. The manifest's
    hash changes whenever a meeting's text changes, so the index refreshes it.
    """
    out_dir = p("public", "chunks")
    os.makedirs(out_dir, exist_ok=True)
    manifest, total = [], 0
    for m in meetings:
        chunks, cur, start, words = [], [], None, 0
        for t, text in m["s"]:
            if start is None:
                start = t
            cur.append(text)
            words += len(text.split())
            if t - start >= max_seconds or words >= max_words:
                chunks.append({"t": start, "text": fix(" ".join(cur), rules)})
                cur, start, words = [], None, 0
        if cur:
            chunks.append({"t": start, "text": fix(" ".join(cur), rules)})
        body = json.dumps({"id": m["id"], "title": m["title"], "date": m["date"], "type": m["type"],
                           "chunks": chunks}, ensure_ascii=False, separators=(",", ":"))
        with open(os.path.join(out_dir, f"{m['id']}.json"), "w", encoding="utf-8") as fh:
            fh.write(body)
        manifest.append({"id": m["id"], "n": len(chunks), "title": m["title"], "date": m["date"], "type": m["type"],
                         "hash": hashlib.sha1(body.encode("utf-8")).hexdigest()[:12]})
        total += len(chunks)
    with open(os.path.join(out_dir, "manifest.json"), "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, separators=(",", ":"))
    return total


if __name__ == "__main__":
    main()
