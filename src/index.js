// ConjuExpert AI Worker — Cloudflare Workers
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

    const contentType = request.headers.get('content-type') || '';

    // --- Audio transcription (multipart/form-data) -> OpenAI Whisper ---
    // Used by browsers where the built-in Web Speech API does not work
    // (e.g. Chrome/Firefox on iOS). Same /api/ai route, detected by content-type.
    if (contentType.includes('multipart/form-data')) {
      try {
        const form = await request.formData();
        const file = form.get('file');
        if (!file) return json({ error: { message: 'Missing audio file' } }, 400);
        const language = (form.get('language') || '').toString().trim();

        const oa = new FormData();
        oa.append('file', file, file.name || 'audio.webm');
        oa.append('model', 'whisper-1');
        oa.append('response_format', 'json');
        if (language) oa.append('language', language);

        const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${env.OPENAI_API_KEY}` },
          body: oa,
        });
        const data = await res.json();
        if (!res.ok) return json({ error: data.error || { message: 'transcription failed' } }, res.status);
        return json({ text: data.text || '' });
      } catch (err) {
        return json({ error: { message: err.message } }, 500);
      }
    }

    // --- Chat completion (JSON) — existing behaviour ---
    let body;
    try { body = await request.json(); } catch {
      return new Response('Invalid JSON', { status: 400 });
    }
    const prompt = body && body.prompt;
    if (!prompt) return new Response('Missing prompt', { status: 400 });

    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.OPENAI_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-4.1-mini',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.5,
          max_tokens: 700,
        }),
      });
      const data = await res.json();
      if (!res.ok) return json({ error: data.error }, res.status);
      const text = data.choices?.[0]?.message?.content || '';
      return json({ text });
    } catch (err) {
      return json({ error: { message: err.message } }, 500);
    }
  },
};
