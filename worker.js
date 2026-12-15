// Folio co-writer proxy for Cloudflare Workers.
// POST /cf  -> Cloudflare Workers AI (open models, free daily allowance) for live co-writing
// POST /    -> Claude API, for serious reviews and Ask
//
// Setup (Workers & Pages > folio-claude > Settings):
//   Bindings: add "Workers AI" with variable name AI
//   Secrets:  ANTHROPIC_API_KEY  your sk-ant-... key
//             FOLIO_TOKEN        long random string, also pasted into Folio's "Worker token"
// Optional variable: ALLOWED_ORIGIN = https://cyrka556.github.io

export default {
  async fetch(request, env) {
    const cors = {
      'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type, x-folio-token',
      'Access-Control-Max-Age': '86400',
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'content-type': 'application/json' } });
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method !== 'POST') return json({ error: { message: 'Method not allowed' } }, 405);
    if (env.FOLIO_TOKEN && request.headers.get('x-folio-token') !== env.FOLIO_TOKEN) {
      return json({ error: { message: 'Wrong or missing worker token' } }, 401);
    }
    const path = new URL(request.url).pathname.replace(/\/+$/, '');

    if (path === '/cf') {
      if (!env.AI) return json({ error: { message: 'Workers AI binding "AI" is missing on the worker' } }, 500);
      const { model, system, user, max_tokens = 900, json: wantJson } = await request.json();
      if (typeof model !== 'string' || !model.startsWith('@cf/')) return json({ error: { message: 'Unknown Workers AI model' } }, 400);
      const input = {
        messages: [{ role: 'system', content: system || '' }, { role: 'user', content: user || '' }],
        max_completion_tokens: Math.min(+max_tokens || 900, 4000),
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
      return json({ text, usage: out?.usage || null });
    }

    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: await request.text(),
    });
    return new Response(upstream.body, { status: upstream.status, headers: { ...cors, 'content-type': 'application/json' } });
  },
};
