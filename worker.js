// Folio co-writer proxy for Cloudflare Workers.
// Keeps your Anthropic API key on Cloudflare instead of in the browser.
//
// Secrets to set (Workers > your worker > Settings > Variables and Secrets):
//   ANTHROPIC_API_KEY  your sk-ant-... key
//   FOLIO_TOKEN        any long random string; paste the same value into Folio's "Worker token"
// Optional variable:
//   ALLOWED_ORIGIN     e.g. https://rhydian.github.io  (defaults to allowing any origin)

export default {
  async fetch(request, env) {
    const origin = env.ALLOWED_ORIGIN || '*';
    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type, x-folio-token',
      'Access-Control-Max-Age': '86400',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: cors });
    if (env.FOLIO_TOKEN && request.headers.get('x-folio-token') !== env.FOLIO_TOKEN) {
      return new Response(JSON.stringify({ error: { message: 'Wrong or missing worker token' } }), {
        status: 401, headers: { ...cors, 'content-type': 'application/json' },
      });
    }
    const body = await request.text();
    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body,
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { ...cors, 'content-type': 'application/json' },
    });
  },
};
