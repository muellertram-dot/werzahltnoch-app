// Netlify Function: erreichbar unter /api
import { getStore } from '@netlify/blobs';
import { handle, ApiError } from './core.mjs';

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Nur POST' }, 405);
  let input;
  try { input = await req.json(); } catch (e) { return json({ error: 'Ungültige Anfrage' }, 400); }
  try {
    const store = getStore({ name: 'wer-zahlt-noch', consistency: 'strong' });
    return json(await handle(input, store));
  } catch (e) {
    if (e instanceof ApiError) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: 'Serverfehler, bitte nochmal versuchen' }, 500);
  }
};

export const config = { path: '/api' };
