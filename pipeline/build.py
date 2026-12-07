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
                         "type": meeting_type(title), "s": segs,
                         "caption_source": "uploaded captions" if "autogen" not in f else "Vimeo automatic captions"})
    meetings.sort(key=lambda m: m["date"], reverse=True)
    missing.sort(key=lambda m: m["date"], reverse=True)
    site = {"missing": missing,
            "meetings": [{k: v for k, v in m.items() if k != "caption_source"} for m in meetings]}
    with open(p("public", "data.json"), "w", encoding="utf-8") as fh:
        json.dump(site, fh, ensure_ascii=False, separators=(",", ":"))
    write_export(meetings, missing)
    shutil.copyfile(p("corrections.tsv"), p("public", "corrections.tsv"))
    n_chunks = write_chunks(meetings, rules)
    n_docs, n_pages, n_dupes = write_documents()
    print(f"{len(meetings)} meetings with transcripts, {len(missing)} without, {fixes} name fixes, {n_chunks} passages")
    print(f"{n_docs} documents, {n_pages} pages ({n_dupes} repeated pages shown once)")


SITE = "https://timberlanemeetingsearch.com"


def stamp(t):
    h, m, sec = t // 3600, (t % 3600) // 60, t % 60
    return f"{h}:{m:02d}:{sec:02d}" if h else f"{m}:{sec:02d}"


def write_export(meetings, missing):
    """Public JSON export for other sites: public/export/meetings.json and one file per meeting."""
    out_dir = p("public", "export", "meetings")
    os.makedirs(out_dir, exist_ok=True)
    index = []
    for m in meetings:
        vimeo = f"https://vimeo.com/{m['id']}"
        body = {
            "id": m["id"], "title": m["title"], "date": m["date"], "type": m["type"],
            "vimeo_url": vimeo, "caption_source": m["caption_source"],
            "segments": [{"start": t, "timestamp": stamp(t), "url": f"{vimeo}#t={t}s", "text": text}
                         for t, text in m["s"]],
        }
        with open(os.path.join(out_dir, f"{m['id']}.json"), "w", encoding="utf-8") as fh:
            json.dump(body, fh, ensure_ascii=False, separators=(",", ":"))
        index.append({"id": m["id"], "title": m["title"], "date": m["date"], "type": m["type"],
                      "vimeo_url": vimeo, "transcript_url": f"{SITE}/export/meetings/{m['id']}.json",
                      "segments": len(m["s"]), "words": sum(len(t.split()) for _, t in m["s"])})
    dates = sorted(m["date"] for m in meetings if m["date"])
    doc = {
        "version": 1,
        "source": SITE,
        "about": f"{SITE}/export/README.txt",
        "coverage": {"from": dates[0] if dates else None, "through": dates[-1] if dates else None},
        "updates": "Twice a week (Wednesday and Friday mornings, US Eastern)",
        "corrections_url": f"{SITE}/corrections.tsv",
        "meetings": index,
        "without_captions": [{"id": x["id"], "title": x["title"], "date": x["date"],
                              "vimeo_url": f"https://vimeo.com/{x['id']}"} for x in missing],
    }
    with open(p("public", "export", "meetings.json"), "w", encoding="utf-8") as fh:
        json.dump(doc, fh, ensure_ascii=False, indent=1)


def doc_title(d):
    label = d.get("label", "")
    kind = "minutes" if d["kind"] == "minutes" else ("agenda" if re.search(r"agenda(?!.*packet)", label, re.I) and len(d.get("pages", [])) <= 2 else "packet")
    extra = []
    if re.search(r"updated", label, re.I): extra.append("updated")
    if re.search(r"organizational", label, re.I): extra.append("organizational meeting")
    elif re.search(r"reg(ular)?\s*meeting", label, re.I): extra.append("regular meeting")
    if re.search(r"public\s*hearing", label, re.I) and not d.get("date"): extra.append("public hearing")
    tail = f" ({', '.join(extra)})" if extra else ""
    if d.get("date") and re.search(r"default\s*budget", label, re.I):
        y, m, dd = d["date"].split("-")
        return f"{d['body']}: Default Budget ({int(m)}/{int(dd)}/{y})"
    if d.get("date") and re.search(r"handout", label, re.I):
        y, m, dd = d["date"].split("-")
        name = re.sub(r"\.pdf$", "", label, flags=re.I)
        return f"{d['body']}: {name} ({int(m)}/{int(dd)}/{y})"
    if d.get("date"):
        y, m, dd = d["date"].split("-")
        return f"{d['body']} {kind}, {int(m)}/{int(dd)}/{y}{tail}"
    name = re.sub(r"\.pdf$", "", label, flags=re.I)
    name = re.sub(r"(?<=[a-z])(?=[A-Z])|(?<=\d)(?=[A-Za-z])|(?<=[A-Za-z])(?=\d{4})", " ", name)
    return f"{d['body']}: {name}"


def write_documents():
    """Packets and minutes: public/docs/manifest.json plus one page file per document.

    A page whose text already appeared in an earlier document is kept but marked
    dup_of, so search shows it once. Document text is published as extracted.
    """
    src = p("documents")
    out_dir = p("public", "docs")
    os.makedirs(out_dir, exist_ok=True)
    files = sorted(f for f in glob.glob(os.path.join(src, "*.json")) if not f.endswith("catalog.json"))
    docs = [json.load(open(f, encoding="utf-8")) for f in files]
    docs.sort(key=lambda d: (d.get("date") or "9999", d["id"]))  # oldest first, so the first copy wins
    first, manifest, pages_total, dupes = {}, [], 0, 0
    for d in docs:
        pages = []
        for pg in d["pages"]:
            words = len(pg["text"].split())
            rec = {"page": pg["page"], "text": pg["text"]}
            if words >= 15 and pg["hash"] in first:
                rec["dup_of"] = first[pg["hash"]]
                dupes += 1
            elif words >= 15:
                first[pg["hash"]] = f"{d['id']}#{pg['page']}"
            pages.append(rec)
        pages_total += len(pages)
        meta = {"id": d["id"], "title": doc_title(d), "body": d["body"], "kind": d["kind"],
                "date": d.get("date", ""), "url": d["url"], "pages": len(pages)}
        body = json.dumps({**meta, "pages": pages}, ensure_ascii=False, separators=(",", ":"))
        with open(os.path.join(out_dir, f"{d['id']}.json"), "w", encoding="utf-8") as fh:
            fh.write(body)
        meta["hash"] = hashlib.sha1(body.encode("utf-8")).hexdigest()[:12]
        manifest.append(meta)
    manifest.sort(key=lambda m: m["date"] or "", reverse=True)
    with open(os.path.join(out_dir, "manifest.json"), "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, separators=(",", ":"))
    return len(docs), pages_total, dupes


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
