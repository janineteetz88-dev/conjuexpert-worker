// ConjuExpert AI Worker — Cloudflare Workers
//
// Ein Endpunkt (/api/ai) mit drei Verhalten:
//   1) multipart/form-data → OpenAI Whisper (Audio-Transkription, iOS-Chrome/Firefox)
//   2) JSON { prompt }             → Chat-Completion (nicht-streamend)
//   3) JSON { prompt, stream:true} → Chat-Completion als Token-Stream (SSE→Text)
//
// Modellwahl je Sprache (Qualität vs. Kosten): Deutsch (schwerste Grammatik)
// nutzt das volle gpt-4.1; alle anderen Sprachen gpt-4.1-mini. Die App schickt
// dazu das Feld { lang } (aktive Lernsprache) mit.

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

    // --- 1) Audio-Transkription (multipart/form-data) → OpenAI Whisper ---
    // Für Browser ohne Web Speech API (z. B. Chrome/Firefox auf iOS).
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

    // --- 2/3) Chat-Completion (JSON) ---
    let body;
    try { body = await request.json(); } catch { return new Response('Invalid JSON', { status: 400 }); }
    const prompt = body && body.prompt;
    if (!prompt) return new Response('Missing prompt', { status: 400 });
    const wantStream = !!(body && body.stream);

    // Qualität vor Kleinstbeträgen: ALLE Sprachen auf das volle gpt-4.1.
    // Das Mini-Modell produzierte in es/fr/nl/en zu oft unnatürliche Sätze
    // (inmueble/chiste/encenderlo-Fälle) — der Preisunterschied pro Satz liegt
    // unter einem Cent, und Sätze werden clientseitig gecacht.
    const model = 'gpt-4.1';

    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.7,
        max_tokens: 4000,
        stream: wantStream,
      }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return json({ error: data.error || { message: 'AI error ' + res.status } }, res.status);
    }

    // Nicht-streamend: wie gehabt einfachen Text zurückgeben.
    if (!wantStream) {
      const data = await res.json();
      const text = data.choices?.[0]?.message?.content || '';
      return json({ text });
    }

    // Streamend: OpenAI-SSE in einen reinen Token-Text-Stream umwandeln.
    const { readable, writable } = new TransformStream();
    (async () => {
      const writer = writable.getWriter();
      const reader = res.body.getReader();
      const dec = new TextDecoder(); const enc = new TextEncoder();
      let buf = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') continue;
            try { const j = JSON.parse(payload); const d = j.choices?.[0]?.delta?.content || ''; if (d) await writer.write(enc.encode(d)); } catch (e) {}
          }
        }
      } catch (e) {}
      try { await writer.close(); } catch (e) {}
    })();
    return new Response(readable, { headers: { ...CORS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' } });
  },
};
