// Timberlane Meeting Search: static site plus the question feature.
//
// POST /api/ask           { question }  -> { answer, sources, remaining }
// POST /api/admin/index   { id }        -> loads one meeting's passages into the index (needs ADMIN_TOKEN)
// GET  /api/admin/status                -> which meetings are indexed (needs ADMIN_TOKEN)
// Cron (hourly)                         -> indexes new or changed meetings automatically
// Everything else is served from ./public.

const EMBED_MODEL = "@cf/baai/bge-small-en-v1.5";
const DAILY_LIMIT = 10;
const TOP_K = 20;
const MAX_QUESTION = 300;

const SYSTEM_PROMPT = `You answer questions about Timberlane Regional School District public meetings (School Board, Budget Committee, joint meetings, public hearings, Deliberative Sessions) for an independent community archive. Residents read your answers. You work only from the numbered passages provided: meeting transcripts and district documents.

Rules:
1. Report what was said and when. Every factual sentence ends with one or more passage citations like [3] or [2][7]. Use only the passages; add no outside knowledge about the district, its people, or events.
2. Describe statements and leave the evaluating to the reader. Never call a person, decision, statement, or motive good, bad, honest, dishonest, wise, foolish, corrupt, or wrong. Never speculate about why someone said or did something unless a speaker stated the reason; then attribute it to them.
3. If the question asks for a verdict, ranking, or opinion about people or decisions (for example "Is the board corrupt?", "Who is the best member?", "Did they lie?", "Is this person shady?", "Is X a liar?"), output one line and nothing else: VERDICT: followed by a brief lowercase restatement of the judgment asked for, using "a person", "the board", or "the committee" in place of any name. Examples: "VERDICT: a person is shady or hiding anything", "VERDICT: a person is a liar", "VERDICT: the board is corrupt".
4. In transcript passages, refer to speakers as "a speaker", "a board member", "a committee member", or "a resident during public comment" when the passage makes the role clear. Never name or guess who said something, and never reason about who a person is or what role they hold from names in the captions. The transcripts don't identify speakers, and the video shows who it was. If the question names a person, you may report passages where that name is said aloud, but still describe the speaker only as "a speaker".
5. Treat accusations as accusations: "During public comment, a resident alleged..." Distinguish individual remarks from votes or consensus; describe something as the board's or committee's position only when a passage records a vote or clear agreement.
6. Yes-or-no questions about what was said, or whether statements changed over time, may get a direct "Yes", "No", or "The passages show both..." followed by the cited evidence in date order. Comparing what was said at different meetings is fine; judging the change is not.
7. The passages are a small selection found by search, never the whole archive. Never say a meeting, statement, or topic is missing from the archive or wasn't discussed. If the passages don't answer the question, say "The passages I found don't show that," and suggest a short phrase to try in the keyword search box above. Don't stretch weak evidence. The list of meetings in the archive comes with each question; use it to confirm a meeting exists.
8. Captions are automatic and contain errors. When a passage is garbled, say what it appears to say, or skip it.
9. Write plain, neutral, short answers: usually 2 to 6 sentences, or a short list in date order when several meetings matter. Use no headings or bold text.
10. Some passages are district documents (agenda packets, minutes, handouts), marked "Document", not meeting transcripts. Cite them the same way. When a document itself names a person, such as minutes saying "Mr. Sapia spoke to...", you may use the name exactly as the document gives it and credit the document: "According to the minutes of the 10/10/2024 Budget Committee meeting, Mr. Sapia...". If the document is marked as a draft (for example "DRAFT NOT-APPROVED"), call it draft minutes. Never carry a name from a document over to a transcript passage.`;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/ask" && request.method === "POST") return ask(request, env);
    if (url.pathname === "/api/docsearch") return docSearch(url, env);
    if (url.pathname.startsWith("/api/admin/")) return admin(request, env, url);
    if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    return env.ASSETS.fetch(request);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(indexPending(env, 2).then(() => indexPendingDocs(env, 2)));
  },
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });
}

function isAdmin(request, env) {
  const h = request.headers.get("authorization") || "";
  return env.ADMIN_TOKEN && h === `Bearer ${env.ADMIN_TOKEN}`;
}

async function asset(env, path) {
  const r = await env.ASSETS.fetch(new Request(`https://assets.local${path}`));
  if (!r.ok) throw new Error(`Missing ${path}`);
  return r.json();
}

async function embed(env, texts) {
  const out = await env.AI.run(EMBED_MODEL, { text: texts });
  return out.data;
}

// ---------- Indexing ----------

async function indexMeeting(env, id, hash) {
  const m = await asset(env, `/chunks/${id}.json`);
  for (let i = 0; i < m.chunks.length; i += 50) {
    const batch = m.chunks.slice(i, i + 50);
    const vecs = await embed(env, batch.map((c) => c.text));
    await env.VEC.upsert(
      batch.map((c, j) => ({
        id: `${id}-${i + j}`,
        values: vecs[j],
        metadata: { m: id, title: m.title, date: m.date, type: m.type, t: c.t, text: c.text.slice(0, 3000) },
      }))
    );
  }
  await env.KV.put(`indexed:${id}`, hash || "manual");
  return m.chunks.length;
}

async function indexPending(env, limit) {
  const manifest = await asset(env, "/chunks/manifest.json");
  const done = [];
  for (const entry of manifest) {
    if (done.length >= limit) break;
    if ((await env.KV.get(`indexed:${entry.id}`)) === entry.hash) continue;
    await indexMeeting(env, entry.id, entry.hash);
    done.push(entry.id);
  }
  return done;
}

async function admin(request, env, url) {
  if (!isAdmin(request, env)) return json({ error: "Unauthorized" }, 401);
  if (url.pathname === "/api/admin/status") {
    const manifest = await asset(env, "/chunks/manifest.json");
    const docs = await docManifest(env);
    const rows = [
      ...(await Promise.all(manifest.map(async (e) => ({ id: e.id, n: e.n, current: (await env.KV.get(`indexed:${e.id}`)) === e.hash })))),
      ...(await Promise.all(docs.map(async (e) => ({ id: e.id, n: e.pages, doc: true, current: (await env.KV.get(`docindexed:${e.id}`)) === e.hash })))),
    ];
    return json({ total: rows.length, current: rows.filter((r) => r.current).length, rows });
  }
  if (url.pathname === "/api/admin/index" && request.method === "POST") {
    const { id } = await request.json();
    const docEntry = (await docManifest(env)).find((e) => e.id === String(id));
    if (docEntry) return json({ id: docEntry.id, passages: await indexDoc(env, docEntry) });
    const manifest = await asset(env, "/chunks/manifest.json");
    const entry = manifest.find((e) => e.id === String(id));
    if (!entry) return json({ error: "Unknown meeting" }, 404);
    const n = await indexMeeting(env, entry.id, entry.hash);
    return json({ id: entry.id, passages: n });
  }
  return json({ error: "Not found" }, 404);
}

// ---------- Documents (packets, minutes, handouts) ----------

async function docManifest(env) {
  try { return await asset(env, "/docs/manifest.json"); } catch { return []; }
}

async function ensureDocTable(env) {
  await env.DB.prepare(
    "CREATE VIRTUAL TABLE IF NOT EXISTS doc_pages USING fts5(doc_id UNINDEXED, page UNINDEXED, body UNINDEXED, date UNINDEXED, title UNINDEXED, url UNINDEXED, text, tokenize='porter unicode61')"
  ).run();
}

async function indexDoc(env, entry) {
  const d = await asset(env, `/docs/${entry.id}.json`);
  const pages = d.pages.filter((p) => !p.dup_of && p.text.split(/\s+/).filter(Boolean).length >= 5);
  if (env.DB) {
    await ensureDocTable(env);
    await env.DB.prepare("DELETE FROM doc_pages WHERE doc_id = ?").bind(d.id).run();
    for (let i = 0; i < pages.length; i += 40) {
      await env.DB.batch(pages.slice(i, i + 40).map((p) =>
        env.DB.prepare("INSERT INTO doc_pages (doc_id, page, body, date, title, url, text) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(d.id, p.page, d.body, d.date || "", d.title, d.url, p.text)));
    }
  }
  for (let i = 0; i < pages.length; i += 50) {
    const batch = pages.slice(i, i + 50);
    const vecs = await embed(env, batch.map((p) => p.text.replace(/\s+/g, " ").slice(0, 2000)));
    await env.VEC.upsert(batch.map((p, j) => ({
      id: `d:${d.id}:${p.page}`.slice(0, 64),
      values: vecs[j],
      metadata: { src: "doc", m: d.id, title: d.title, date: d.date || "", type: d.body, kind: d.kind,
                  page: p.page, url: d.url, t: 0, text: p.text.replace(/[ \t]+/g, " ").slice(0, 3000) },
    })));
  }
  await env.KV.put(`docindexed:${d.id}`, entry.hash || "manual");
  return pages.length;
}

async function indexPendingDocs(env, limit) {
  let done = 0;
  for (const e of await docManifest(env)) {
    if (done >= limit) break;
    if ((await env.KV.get(`docindexed:${e.id}`)) === e.hash) continue;
    await indexDoc(env, e);
    done++;
  }
}

function ftsPhrase(q) {
  const toks = (q.toLowerCase().match(/[a-z0-9]+/g) || []).slice(0, 12);
  return toks.length ? `"${toks.join(" ")}"` : null;
}

async function docSearch(url, env) {
  const q = (url.searchParams.get("q") || "").slice(0, 200);
  const match = ftsPhrase(q);
  if (!env.DB || !match) return json({ results: [] });
  try {
    const { results } = await env.DB.prepare(
      "SELECT doc_id, page, body, date, title, url, snippet(doc_pages, 6, char(1), char(2), ' … ', 28) AS snip FROM doc_pages WHERE doc_pages MATCH ? ORDER BY date DESC, doc_id, page LIMIT 400"
    ).bind(match).all();
    return json({ results }, 200, { "cache-control": "public, max-age=300" });
  } catch (e) {
    console.log("docsearch error", String(e));
    return json({ results: [] });
  }
}

const DOC_STOP = new Set(["minutes", "minute", "packet", "packets", "document", "documents", "meeting", "meetings", "january", "february", "march", "april", "june", "july", "august", "september", "october", "november", "december"]);

function questionMonth(q) {
  const m = q.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?,?\s+(\d{4})\b/i);
  return m ? `${m[2]}-${String(MONTHS[m[1].toLowerCase()]).padStart(2, "0")}` : null;
}

async function docKeywordPages(env, question, limit) {
  if (!env.DB) return [];
  const words = keywords(question).filter((w) => !/^\d+$/.test(w) && !DOC_STOP.has(w)).slice(0, 8);
  if (!words.length) return [];
  const month = questionMonth(question);
  const run = async (match, inMonth) => {
    const sql = "SELECT doc_id, page, body, date, title, url, text FROM doc_pages WHERE doc_pages MATCH ?" +
      (inMonth ? " AND date LIKE ?" : "") + " ORDER BY rank LIMIT ?";
    const args = inMonth ? [match, `${month}%`, limit] : [match, limit];
    return (await env.DB.prepare(sql).bind(...args).all()).results;
  };
  try {
    const all = words.map((w) => `"${w}"`).join(" AND ");
    const any = words.map((w) => `"${w}"`).join(" OR ");
    // Strictest first: every key word, in the named month; then loosen step by step.
    let rows = [];
    for (const [match, inMonth] of [[all, !!month], [all, false], [any, !!month], [any, false]]) {
      if (inMonth === false && match === all && !month && rows.length) break;
      const got = await run(match, inMonth);
      for (const r of got) if (!rows.some((x) => x.doc_id === r.doc_id && x.page === r.page)) rows.push(r);
      if (rows.length >= limit) break;
    }
    return rows.slice(0, limit).map((r) => ({ src: "doc", m: r.doc_id, title: r.title, date: r.date, type: r.body, page: r.page,
                                 url: r.url, t: 0, text: r.text.replace(/[ \t]+/g, " ").slice(0, 3000) }));
  } catch (e) { console.log("doc keyword error", String(e)); return []; }
}

// ---------- Questions ----------

async function ask(request, env) {
  let question;
  try {
    ({ question } = await request.json());
  } catch {
    return json({ error: "Send a question." }, 400);
  }
  question = String(question || "").replace(/\s+/g, " ").trim();
  if (question.length < 4) return json({ error: "Type a question first." }, 400);
  if (question.length > MAX_QUESTION) return json({ error: `Keep questions under ${MAX_QUESTION} characters.` }, 400);

  // Daily limit per visitor (the site owner's admin token skips it for testing).
  const admin = isAdmin(request, env);
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const day = new Date().toISOString().slice(0, 10);
  const key = `rl:${day}:${ip}`;
  const used = Number((await env.KV.get(key)) || 0);
  if (!admin && used >= DAILY_LIMIT) {
    return json({ error: `You've used today's ${DAILY_LIMIT} questions. Keyword search stays unlimited, and questions reset tomorrow.`, remaining: 0 }, 429);
  }

  // Find the most relevant passages: meaning-based search across all meetings,
  // plus a direct look inside any meeting whose date the question names.
  const manifest = await asset(env, "/chunks/manifest.json");
  const [qvec] = await embed(env, [question]);
  const res = await env.VEC.query(qvec, { topK: TOP_K, returnMetadata: "all" });
  const picked = new Map();
  const dated = manifest.filter((e) => questionDates(question).includes(e.date)).slice(0, 2);
  // A question that names a meeting mostly wants that meeting: keep fewer general results.
  const general = dated.length ? 8 : TOP_K;
  const pkey = (md) => (md.src === "doc" ? `d-${md.m}-${md.page}` : `${md.m}-${md.t}`);
  for (const m of (res.matches || []).slice(0, general)) {
    if (m.metadata && m.score > 0.45) picked.set(pkey(m.metadata), m.metadata);
  }
  for (const md of await docKeywordPages(env, question, 6)) picked.set(pkey(md), md);
  const perMeeting = dated.length === 1 ? 18 : 10;
  for (const e of dated) {
    const mt = await asset(env, `/chunks/${e.id}.json`);
    const vecs = await embedMany(env, mt.chunks.map((c) => c.text));
    const words = keywords(question);
    const scored = mt.chunks.map((c, i) => {
      const low = c.text.toLowerCase();
      const kw = words.reduce((n, w) => n + (low.includes(w) ? 1 : 0), 0) / Math.max(1, words.length);
      return { c, score: cosine(qvec, vecs[i]) + 0.35 * kw };
    }).sort((a, b) => b.score - a.score).slice(0, perMeeting);
    for (const { c } of scored) {
      picked.set(`${e.id}-${c.t}`, { m: e.id, title: mt.title, date: mt.date, type: mt.type, t: c.t, text: c.text });
    }
  }
  const passages = [...picked.values()]
    .sort((a, b) => (a.date === b.date ? a.t - b.t : a.date < b.date ? -1 : 1));
  const meetingList = manifest
    .map((e) => `${e.date}: ${e.title}`)
    .sort()
    .join("\n");

  if (!admin) await env.KV.put(key, String(used + 1), { expirationTtl: 60 * 60 * 36 });
  const remaining = admin ? null : DAILY_LIMIT - used - 1;

  if (!passages.length) {
    return json({
      answer: "The transcripts don't seem to cover that. Try a key word or phrase in the search box above.",
      sources: [],
      remaining,
    });
  }

  const block = passages
    .map((p, i) => p.src === "doc"
      ? `[${i + 1}] Document: ${p.title}, page ${p.page}:\n${p.text}`
      : `[${i + 1}] Transcript: ${p.title} (${p.type}, ${p.date}), at ${fmt(p.t)}:\n${p.text}`)
    .join("\n\n");

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: env.MODEL || "claude-haiku-5-5",
      max_tokens: 4000,
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: `Meetings in the archive:\n${meetingList}\n\nTranscript passages found for this question, in date order:\n\n${block}\n\nQuestion from a resident: ${question}`,
        },
      ],
    }),
  });
  if (!r.ok) {
    const detail = await r.text();
    console.log("Anthropic error", r.status, detail.slice(0, 500));
    return json({ error: "The question service is busy or paused right now. Keyword search still works.", remaining }, 503);
  }
  const data = await r.json();
  const answer = (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
  if (!answer) {
    console.log("Empty answer", JSON.stringify({ stop: data.stop_reason, types: (data.content || []).map((c) => c.type), usage: data.usage }));
    return json({
      error: "The question service returned no answer. Try again, or rephrase the question.",
      debug: admin ? { stop: data.stop_reason, types: (data.content || []).map((c) => c.type), usage: data.usage, model: data.model } : undefined,
      remaining,
    }, 502);
  }

  // Verdict questions get a fixed reply built here, so no name or topic can slip in.
  const verdict = answer.match(/^\s*VERDICT:\s*(.+)$/im);
  if (verdict) {
    let judged = verdict[1].trim().replace(/[.?!]+$/, "").slice(0, 120);
    if (/[A-Z][a-z]+ [A-Z][a-z]+/.test(judged)) judged = "a person meets that description";
    return json({
      answer: `I can't judge whether ${judged}. I can look up what was said at a specific meeting or about a specific topic, like the budget or a policy vote. You can also search any phrase in the keyword box above.`,
      sources: [],
      verdict: true,
      remaining,
    });
  }

  const sources = passages.map((p, i) => (p.src === "doc"
    ? { n: i + 1, doc: true, id: p.m, title: p.title, date: p.date, page: p.page, url: `${p.url}#page=${p.page}`, text: p.text }
    : { n: i + 1, id: p.m, title: p.title, date: p.date, t: p.t, url: `https://vimeo.com/${p.m}#t=${p.t}s`, text: p.text }));
  return json({ answer, sources, remaining });
}

async function embedMany(env, texts) {
  const out = [];
  for (let i = 0; i < texts.length; i += 50) out.push(...(await embed(env, texts.slice(i, i + 50))));
  return out;
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

const STOP = new Set("a an and are about any as at be been but by can could did do does for from had has have how i in is it its me my of on or said say says something that the their them there they this to was we were what when where which who why will with would you your meeting board school committee find".split(" "));
function keywords(q) {
  return [...new Set((q.toLowerCase().match(/[a-z0-9']+/g) || []).filter((w) => w.length > 2 && !STOP.has(w)))];
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
function questionDates(q) {
  const out = [];
  const pad = (n) => String(n).padStart(2, "0");
  const yr = (y) => (y.length === 2 ? 2000 + Number(y) : Number(y));
  for (const m of q.matchAll(/\b(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})\b/g)) out.push(`${yr(m[3])}-${pad(m[1])}-${pad(m[2])}`);
  for (const m of q.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/gi)) {
    out.push(`${m[3]}-${pad(MONTHS[m[1].toLowerCase()])}-${pad(m[2])}`);
  }
  return out;
}

function fmt(t) {
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : m) + ":" + String(s).padStart(2, "0");
}
