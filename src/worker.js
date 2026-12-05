// Timberlane Meeting Search: static site plus the question feature.
//
// POST /api/ask           { question }  -> { answer, sources, remaining }
// POST /api/admin/index   { id }        -> loads one meeting's passages into the index (needs ADMIN_TOKEN)
// GET  /api/admin/status                -> which meetings are indexed (needs ADMIN_TOKEN)
// Cron (hourly)                         -> indexes new or changed meetings automatically
// Everything else is served from ./public.

const EMBED_MODEL = "@cf/baai/bge-small-en-v1.5";
const DAILY_LIMIT = 5;
const TOP_K = 20;
const MAX_QUESTION = 300;

const SYSTEM_PROMPT = `You answer questions about Timberlane Regional School District public meetings (School Board, Budget Committee, joint meetings, public hearings, Deliberative Sessions) for an independent community archive. Residents read your answers. You work only from the numbered transcript passages provided.

Rules:
1. Report what was said and when. Every factual sentence ends with one or more passage citations like [3] or [2][7]. Use only the passages; add no outside knowledge about the district, its people, or events.
2. Describe statements and leave the evaluating to the reader. Never call a person, decision, statement, or motive good, bad, honest, dishonest, wise, foolish, corrupt, or wrong. Never speculate about why someone said or did something unless a speaker stated the reason; then attribute it to them.
3. If the question asks for a verdict, ranking, or opinion (for example "Is the board corrupt?", "Who is the best member?", "Did they lie?"), reply in one or two sentences that you can't make judgments about people or decisions, then offer to look up what was said about a specific topic, suggesting one or two topics drawn from the question. Give no citations in that case.
4. Refer to speakers as "a speaker", "a board member", "a committee member", or "a resident during public comment" when the passage makes the role clear. Never name or guess who said something. The transcripts don't identify speakers, and the video shows who it was.
5. Treat accusations as accusations: "During public comment, a resident alleged..." Distinguish individual remarks from votes or consensus; describe something as the board's or committee's position only when a passage records a vote or clear agreement.
6. Yes-or-no questions about what was said, or whether statements changed over time, may get a direct "Yes", "No", or "The passages show both..." followed by the cited evidence in date order. Comparing what was said at different meetings is fine; judging the change is not.
7. If the passages don't answer the question, say so plainly and suggest a keyword to try in the search box. Don't stretch weak evidence.
8. Captions are automatic and contain errors. When a passage is garbled, say what it appears to say, or skip it.
9. Write plain, neutral, short answers: usually 2 to 6 sentences, or a short list in date order when several meetings matter. Use no headings or bold text.`;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/ask" && request.method === "POST") return ask(request, env);
    if (url.pathname.startsWith("/api/admin/")) return admin(request, env, url);
    if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    return env.ASSETS.fetch(request);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(indexPending(env, 2));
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
    const rows = await Promise.all(
      manifest.map(async (e) => ({ id: e.id, n: e.n, current: (await env.KV.get(`indexed:${e.id}`)) === e.hash }))
    );
    return json({ total: rows.length, current: rows.filter((r) => r.current).length, rows });
  }
  if (url.pathname === "/api/admin/index" && request.method === "POST") {
    const { id } = await request.json();
    const manifest = await asset(env, "/chunks/manifest.json");
    const entry = manifest.find((e) => e.id === String(id));
    if (!entry) return json({ error: "Unknown meeting" }, 404);
    const n = await indexMeeting(env, entry.id, entry.hash);
    return json({ id: entry.id, passages: n });
  }
  return json({ error: "Not found" }, 404);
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

  // Find the most relevant passages.
  const [qvec] = await embed(env, [question]);
  const res = await env.VEC.query(qvec, { topK: TOP_K, returnMetadata: "all" });
  const passages = (res.matches || [])
    .filter((m) => m.metadata && m.score > 0.45)
    .map((m) => m.metadata)
    .sort((a, b) => (a.date === b.date ? a.t - b.t : a.date < b.date ? -1 : 1));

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
    .map((p, i) => `[${i + 1}] ${p.title} (${p.type}, ${p.date}), at ${fmt(p.t)}:\n${p.text}`)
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
          content: `Transcript passages, in date order:\n\n${block}\n\nQuestion from a resident: ${question}`,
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

  const sources = passages.map((p, i) => ({
    n: i + 1,
    id: p.m,
    title: p.title,
    date: p.date,
    t: p.t,
    url: `https://vimeo.com/${p.m}#t=${p.t}s`,
    text: p.text,
  }));
  return json({ answer, sources, remaining });
}

function fmt(t) {
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : m) + ":" + String(s).padStart(2, "0");
}
