// Folio co-writer proxy for Cloudflare Workers.
// POST /cf  -> Cloudflare Workers AI (open models, free daily allowance) for live co-writing
// POST /    -> Claude API, for serious reviews and Ask
//
// Setup (Workers & Pages > folio-claude > Settings):
//   Bindings: add "Workers AI" with variable name AI
//             add "D1 database" folio-db with variable name DB
//   Secrets:  ANTHROPIC_API_KEY  your sk-ant-... key
//             FOLIO_TOKEN        long random string, also pasted into Folio's "Worker token"
// Optional variable: ALLOWED_ORIGIN = https://cyrka556.github.io

export default {
  async fetch(request, env) {
    const cors = {
      'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type, x-folio-token',
      'Access-Control-Max-Age': '86400',
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'content-type': 'application/json' } });
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (env.FOLIO_TOKEN && request.headers.get('x-folio-token') !== env.FOLIO_TOKEN) {
      return json({ error: { message: 'Wrong or missing worker token' } }, 401);
    }
    const path = new URL(request.url).pathname.replace(/\/+$/, '');

    if (path.startsWith('/data/')) {
      if (!env.FOLIO_TOKEN) return json({ error: { message: 'Set FOLIO_TOKEN before using storage' } }, 403);
      if (!env.DB) return json({ error: { message: 'D1 binding "DB" is missing on the worker' } }, 500);
      return data(request, env, path, json);
    }
    if (request.method !== 'POST') return json({ error: { message: 'Method not allowed' } }, 405);

    if (path === '/cf') {
      if (!env.AI) return json({ error: { message: 'Workers AI binding "AI" is missing on the worker' } }, 500);
      const { model, system, user, max_tokens = 900, json: wantJson } = await request.json();
      if (typeof model !== 'string' || !model.startsWith('@cf/')) return json({ error: { message: 'Unknown Workers AI model' } }, 400);
      const input = {
        messages: [{ role: 'system', content: system || '' }, { role: 'user', content: user || '' }],
        max_completion_tokens: Math.min(+max_tokens || 900, 8000),
        temperature: 0.2,
      };
      let out;
      try {
        out = await env.AI.run(model, wantJson ? { ...input, response_format: { type: 'json_object' } } : input);
      } catch (e) {
        if (!wantJson) return json({ error: { message: String(e.message || e) } }, 502);
        try { out = await env.AI.run(model, input); } catch (e2) { return json({ error: { message: String(e2.message || e2) } }, 502); }
      }
      let text = out?.choices?.[0]?.message?.content ?? out?.response ?? '';
      if (typeof text !== 'string') text = JSON.stringify(text);
      return json({ text, finish: out?.choices?.[0]?.finish_reason || null, usage: out?.usage || null });
    }

    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: await request.text(),
    });
    return new Response(upstream.body, { status: upstream.status, headers: { ...cors, 'content-type': 'application/json' } });
  },
};

// ---- central project storage (D1) ----
// projects(id, meta, updated)  docs(id, project_id, data, updated)
async function data(request, env, path, json) {
  const m = path.match(/^\/data\/projects(?:\/([\w-]+))?$/);
  if (!m) return json({ error: { message: 'Not found' } }, 404);
  const id = m[1], db = env.DB;

  if (!id && request.method === 'GET') {
    const { results } = await db.prepare('SELECT id, meta, updated FROM projects').all();
    return json({ projects: results.map((r) => ({ id: r.id, updated: r.updated, meta: JSON.parse(r.meta) })) });
  }
  if (id && request.method === 'GET') {
    const p = await db.prepare('SELECT meta, updated FROM projects WHERE id = ?').bind(id).first();
    if (!p) return json({ error: { message: 'No such project' } }, 404);
    const { results } = await db.prepare('SELECT id, data, updated FROM docs WHERE project_id = ?').bind(id).all();
    return json({ id, updated: p.updated, meta: JSON.parse(p.meta), docs: results.map((r) => ({ ...JSON.parse(r.data), updated: r.updated })) });
  }
  if (id && request.method === 'PUT') {
    const body = await request.json();
    const now = Date.now();
    const stmts = [db.prepare('INSERT INTO projects (id, meta, updated) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET meta = ?2, updated = ?3')
      .bind(id, JSON.stringify(body.meta || {}), now)];
    for (const d of body.docs || []) {
      stmts.push(db.prepare('INSERT INTO docs (id, project_id, data, updated) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET data = ?3, updated = ?4, project_id = ?2')
        .bind(d.id, id, JSON.stringify(d), now));
    }
    for (const docId of body.deleted || []) stmts.push(db.prepare('DELETE FROM docs WHERE id = ? AND project_id = ?').bind(docId, id));
    for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
    return json({ ok: true, updated: now });
  }
  if (id && request.method === 'DELETE') {
    await db.batch([db.prepare('DELETE FROM docs WHERE project_id = ?').bind(id), db.prepare('DELETE FROM projects WHERE id = ?').bind(id)]);
    return json({ ok: true });
  }
  return json({ error: { message: 'Method not allowed' } }, 405);
}
