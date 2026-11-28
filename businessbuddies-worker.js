/**
 * BusinessBuddies Cloudflare Worker
 * Endpoints:
 *   POST /audit-receipt        -> Gemini Vision receipt OCR (merchant, date, total, category, lineItems)
 *   POST /identify-item        -> Gemini Vision single item identification
 *   POST /batch-identify-items -> Gemini Vision multi-item identification
 *   GET  /lookup-barcode       -> Fast ISBN / UPC title lookup (Open Library + optional KV cache)
 *   POST /sync/create, GET /sync/pull, POST /sync/push -> 2-person partner sync (KV: BB_SYNC_DB)
 *
 * Required Secret: GEMINI_API_KEY
 * Optional KV Binding: BB_CATALOG_DB
 * Required for sync: KV Binding BB_SYNC_DB
 * Optional variable: ALLOWED_ORIGINS  (comma separated, e.g. "https://ericwoodliff54.github.io,https://localhost,capacitor://localhost").
 *   When it is not set the worker keeps accepting every origin, exactly as before.
 *
 * Note: the per-IP limiter below lives in each worker instance's memory, so it only slows casual abuse.
 * For a hard limit add a Cloudflare Rate Limiting rule (Security > WAF > Rate limiting rules) on this worker's routes.
 */

const MAX_IMAGE_B64_CHARS = 8_000_000; // about 6 MB of image
const MAX_BODY_BYTES = 12_000_000;
const MAX_SYNC_PROJECT_CHARS = 8_000_000;
const ROOM_TTL_SECONDS = 60 * 60 * 24 * 365; // a room that nobody touches for a year is removed; every push renews it
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

const BASE_CORS = {
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Sync-Secret',
};

function applyCors(headers, request, env) {
  const list = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  Object.entries(BASE_CORS).forEach(([k, v]) => headers.set(k, v));
  if (!list.length) {
    headers.set('Access-Control-Allow-Origin', '*');
    return true;
  }
  const origin = request.headers.get('Origin');
  headers.set('Vary', 'Origin');
  if (origin && list.includes(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
    return true;
  }
  return !origin; // requests with no Origin header (not from a browser page) are not blocked here
}

const RATE_BUCKETS = new Map();
function checkEdgeRateLimit(ip, route, limitPerMin) {
  const now = Date.now();
  if (RATE_BUCKETS.size > 5000) {
    for (const [k, v] of RATE_BUCKETS) {
      if (!v.length || now - v[v.length - 1] > 60000) RATE_BUCKETS.delete(k);
    }
  }
  const key = `${ip}:${route}`;
  const entry = RATE_BUCKETS.get(key) || [];
  const fresh = entry.filter((t) => now - t < 60000);
  if (fresh.length >= limitPerMin) {
    RATE_BUCKETS.set(key, fresh);
    return false;
  }
  fresh.push(now);
  RATE_BUCKETS.set(key, fresh);
  return true;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 characters, so each random byte maps evenly
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = 'BB-';
  for (let i = 0; i < 6; i++) out += chars[bytes[i] % chars.length];
  return out;
}

function generateSecret() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  a = String(a || '');
  b = String(b || '');
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function getSecret(request, url) {
  // The header is preferred because URLs end up in logs. The query string is still accepted for older app versions.
  return (request.headers.get('X-Sync-Secret') || url.searchParams.get('secret') || '').trim();
}

async function readJson(request) {
  const len = parseInt(request.headers.get('Content-Length') || '0', 10);
  if (len > MAX_BODY_BYTES) return { tooBig: true };
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return { tooBig: true };
    return { body: JSON.parse(text) };
  } catch {
    return { bad: true };
  }
}

// One place that talks to Gemini. The key goes in a header, not in the URL.
async function askGemini(env, { prompt, rawBase64, mimeType, temperature }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: rawBase64 } }] }],
        generationConfig: { temperature, responseMimeType: 'application/json' },
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      return { response: jsonResponse({ error: 'Gemini API error', detail: errText.slice(0, 200) }, 502) };
    }
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const cleaned = text.replace(/^```json\s*|```$/g, '').trim();
    try {
      return { parsed: JSON.parse(cleaned) };
    } catch {
      return { response: jsonResponse({ error: 'The model returned something that was not valid JSON. Try again.' }, 502) };
    }
  } catch (err) {
    const msg = err.name === 'AbortError' ? 'Request timed out after 25s.' : err.message;
    return { response: jsonResponse({ error: msg }, 504) };
  } finally {
    clearTimeout(timer);
  }
}

// Shared checks for the three image endpoints. Returns { error } (a Response) or { rawBase64, mimeType }.
async function readImageRequest(request, env, ip, route, limit) {
  if (!checkEdgeRateLimit(ip, route, limit)) {
    return { error: jsonResponse({ error: 'Rate limit exceeded. Please wait a minute.' }, 429) };
  }
  if (!env.GEMINI_API_KEY) {
    return { error: jsonResponse({ error: 'Worker missing GEMINI_API_KEY secret.' }, 500) };
  }
  const parsed = await readJson(request);
  if (parsed.tooBig) return { error: jsonResponse({ error: 'Image is too large. Try a smaller photo.' }, 413) };
  if (parsed.bad) return { error: jsonResponse({ error: 'Invalid JSON body.' }, 400) };
  const body = parsed.body || {};
  const rawBase64 = String(body.imageBase64 || '').replace(/^data:image\/[a-zA-Z+]+;base64,/, '');
  const mimeType = String(body.mimeType || 'image/jpeg').toLowerCase();
  if (!rawBase64) return { error: jsonResponse({ error: 'Missing imageBase64.' }, 400) };
  if (rawBase64.length > MAX_IMAGE_B64_CHARS) return { error: jsonResponse({ error: 'Image is too large. Try a smaller photo.' }, 413) };
  if (!ALLOWED_MIME.has(mimeType)) return { error: jsonResponse({ error: 'Unsupported image type.' }, 415) };
  return { rawBase64, mimeType };
}

async function handle(request, env) {
  const url = new URL(request.url);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  if (url.pathname === '/audit-receipt' && request.method === 'POST') {
    const img = await readImageRequest(request, env, ip, 'audit-receipt', 18);
    if (img.error) return img.error;
    const prompt = `Extract receipt details for a reselling / side-hustle expense log.
Return ONLY valid JSON (no markdown fences) with this exact shape:
{
  "merchant": "Store or vendor name",
  "date": "YYYY-MM-DD or empty string",
  "total": 0.00,
  "category": "One of: Acquisition / Bid | Transportation / Gas | Supplies & Boxes | Platform Fees | Storage Rent | Other",
  "summaryTitle": "Short 3-6 word expense title like 'Home Depot - Boxes & Tape'",
  "lineItems": [{"name": "Item description", "qty": 1, "price": 0.00}]
}`;
    const out = await askGemini(env, { prompt, rawBase64: img.rawBase64, mimeType: img.mimeType, temperature: 0.1 });
    if (out.response) return out.response;
    return jsonResponse({ ok: true, receipt: out.parsed });
  }

  if (url.pathname === '/identify-item' && request.method === 'POST') {
    const img = await readImageRequest(request, env, ip, 'identify-item', 18);
    if (img.error) return img.error;
    const prompt = `Identify this secondhand / resale item from the photo for an online marketplace listing.
Return ONLY valid JSON (no markdown fences) with this exact shape:
{
  "title": "Concise 4-8 word listing title with brand/model if visible",
  "suggestedPrice": 0.00,
  "platform": "One of: Facebook Marketplace | eBay | OfferUp | Mercari",
  "conditionNotes": "Brief 1-sentence condition & selling note"
}`;
    const out = await askGemini(env, { prompt, rawBase64: img.rawBase64, mimeType: img.mimeType, temperature: 0.2 });
    if (out.response) return out.response;
    return jsonResponse({ ok: true, item: out.parsed });
  }

  if (url.pathname === '/batch-identify-items' && request.method === 'POST') {
    const img = await readImageRequest(request, env, ip, 'batch-identify-items', 12);
    if (img.error) return img.error;
    const prompt = `Identify ALL distinct sellable items visible on this table/haul photo for a resale inventory list.
Return ONLY valid JSON (no markdown fences) with this exact shape:
{
  "items": [
    {
      "title": "Concise 3-7 word item title with brand if visible",
      "suggestedPrice": 0.00,
      "platform": "One of: Facebook Marketplace | eBay | OfferUp | Mercari",
      "conditionNotes": "Brief 1-sentence note"
    }
  ]
}`;
    const out = await askGemini(env, { prompt, rawBase64: img.rawBase64, mimeType: img.mimeType, temperature: 0.2 });
    if (out.response) return out.response;
    return jsonResponse({ ok: true, items: Array.isArray(out.parsed.items) ? out.parsed.items : [] });
  }

  if (url.pathname === '/lookup-barcode' && request.method === 'GET') {
    if (!checkEdgeRateLimit(ip, 'lookup-barcode', 25)) {
      return jsonResponse({ error: 'Rate limit exceeded.' }, 429);
    }
    const code = (url.searchParams.get('code') || '').replace(/[^0-9A-Za-z-]/g, '');
    if (!code) return jsonResponse({ found: false }, 400);

    // 1. Optional KV cache check
    if (env.BB_CATALOG_DB) {
      try {
        const cached = await env.BB_CATALOG_DB.get(`barcode:${code}`, 'json');
        if (cached && cached.title) return jsonResponse({ found: true, ...cached, source: 'kv' });
      } catch {}
    }

    // 2. ISBN lookup via Open Library (books/media)
    if (/^(978|979)\d{10}$/.test(code) || /^\d{9}[0-9X]$/.test(code)) {
      try {
        const olRes = await fetch(`https://openlibrary.org/isbn/${code}.json`);
        if (olRes.ok) {
          const book = await olRes.json();
          if (book && book.title) {
            const payload = { title: book.title, brand: 'Book / ISBN', category: 'Media' };
            if (env.BB_CATALOG_DB) {
              env.BB_CATALOG_DB.put(`barcode:${code}`, JSON.stringify(payload)).catch(() => {});
            }
            return jsonResponse({ found: true, ...payload, source: 'openlibrary' });
          }
        }
      } catch {}
    }

    return jsonResponse({ found: false, code });
  }

  // --- 2-PERSON QR PARTNER SYNC (KV: BB_SYNC_DB) ---
  if (url.pathname === '/sync/create' && request.method === 'POST') {
    if (!checkEdgeRateLimit(ip, 'sync', 30)) {
      return jsonResponse({ error: 'Rate limit exceeded.' }, 429);
    }
    if (!env.BB_SYNC_DB) {
      return jsonResponse({ error: 'Worker missing BB_SYNC_DB KV namespace binding.' }, 500);
    }
    const parsed = await readJson(request);
    if (parsed.tooBig) return jsonResponse({ error: 'Project is too large to sync.' }, 413);
    if (parsed.bad) return jsonResponse({ error: 'Invalid JSON.' }, 400);
    const body = parsed.body || {};
    if (!body.project || !body.project.id) {
      return jsonResponse({ error: 'Missing project payload.' }, 400);
    }
    if (JSON.stringify(body.project).length > MAX_SYNC_PROJECT_CHARS) {
      return jsonResponse({ error: 'Project is too large to sync.' }, 413);
    }

    // Never reuse a room code that already exists, because that would overwrite someone else's ledger.
    let code = '';
    for (let i = 0; i < 8; i++) {
      const candidate = generateRoomCode();
      const taken = await env.BB_SYNC_DB.get(`room:${candidate}`);
      if (!taken) { code = candidate; break; }
    }
    if (!code) return jsonResponse({ error: 'Could not allocate a room code. Try again.' }, 503);

    const syncSecret = generateSecret();
    const record = {
      code,
      syncSecret,
      version: 1,
      updatedAt: new Date().toISOString(),
      project: body.project,
    };
    await env.BB_SYNC_DB.put(`room:${code}`, JSON.stringify(record), { expirationTtl: ROOM_TTL_SECONDS });
    return jsonResponse({ ok: true, code, syncSecret, version: 1, updatedAt: record.updatedAt });
  }

  if (url.pathname === '/sync/pull' && request.method === 'GET') {
    if (!checkEdgeRateLimit(ip, 'sync', 60)) {
      return jsonResponse({ error: 'Rate limit exceeded.' }, 429);
    }
    if (!env.BB_SYNC_DB) {
      return jsonResponse({ error: 'Worker missing BB_SYNC_DB KV namespace binding.' }, 500);
    }
    const code = (url.searchParams.get('code') || '').trim().toUpperCase();
    const secret = getSecret(request, url);
    if (!code || !secret) {
      return jsonResponse({ error: 'Missing code or secret.' }, 400);
    }
    const record = await env.BB_SYNC_DB.get(`room:${code}`, 'json');
    if (!record) {
      return jsonResponse({ error: 'Sync room not found.' }, 404);
    }
    if (!safeEqual(record.syncSecret, secret)) {
      return jsonResponse({ error: 'Invalid sync secret.' }, 403);
    }
    return jsonResponse({
      ok: true,
      code: record.code,
      version: record.version,
      updatedAt: record.updatedAt,
      project: record.project,
    });
  }

  if (url.pathname === '/sync/push' && request.method === 'POST') {
    if (!checkEdgeRateLimit(ip, 'sync', 60)) {
      return jsonResponse({ error: 'Rate limit exceeded.' }, 429);
    }
    if (!env.BB_SYNC_DB) {
      return jsonResponse({ error: 'Worker missing BB_SYNC_DB KV namespace binding.' }, 500);
    }
    const parsed = await readJson(request);
    if (parsed.tooBig) return jsonResponse({ error: 'Project is too large to sync.' }, 413);
    if (parsed.bad) return jsonResponse({ error: 'Invalid JSON.' }, 400);
    const body = parsed.body || {};
    const code = String(body.code || '').trim().toUpperCase();
    const secret = String(body.secret || getSecret(request, url)).trim();
    if (!code || !secret || !body.project) {
      return jsonResponse({ error: 'Missing code, secret, or project.' }, 400);
    }
    if (JSON.stringify(body.project).length > MAX_SYNC_PROJECT_CHARS) {
      return jsonResponse({ error: 'Project is too large to sync.' }, 413);
    }
    const existing = await env.BB_SYNC_DB.get(`room:${code}`, 'json');
    if (!existing) {
      return jsonResponse({ error: 'Sync room not found.' }, 404);
    }
    if (!safeEqual(existing.syncSecret, secret)) {
      return jsonResponse({ error: 'Invalid sync secret.' }, 403);
    }
    const currentVersion = existing.version || 1;
    // Newer apps say which version their edits were based on. If the room has moved on, refuse the push and hand back
    // the current copy so the app can merge instead of overwriting the partner's changes. Older apps omit baseVersion.
    if (body.baseVersion !== undefined && body.baseVersion !== null && Number(body.baseVersion) !== currentVersion) {
      return jsonResponse({
        ok: false,
        conflict: true,
        error: 'Version conflict',
        version: currentVersion,
        updatedAt: existing.updatedAt,
        project: existing.project,
      }, 409);
    }
    const nextVersion = currentVersion + 1;
    const updated = {
      code,
      syncSecret: existing.syncSecret,
      version: nextVersion,
      updatedAt: new Date().toISOString(),
      project: body.project,
    };
    await env.BB_SYNC_DB.put(`room:${code}`, JSON.stringify(updated), { expirationTtl: ROOM_TTL_SECONDS });
    return jsonResponse({ ok: true, code, version: nextVersion, updatedAt: updated.updatedAt });
  }

  return jsonResponse({ ok: true, service: 'businessbuddies-worker', version: '1.4.0' });
}

export default {
  async fetch(request, env) {
    const headers = new Headers();
    const originOk = applyCors(headers, request, env);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: originOk ? 204 : 403, headers });
    }
    if (!originOk) {
      headers.set('Content-Type', 'application/json');
      return new Response(JSON.stringify({ error: 'Origin not allowed.' }), { status: 403, headers });
    }
    let res;
    try {
      res = await handle(request, env);
    } catch (err) {
      res = jsonResponse({ error: 'Unexpected worker error.' }, 500);
    }
    const out = new Headers(res.headers);
    headers.forEach((v, k) => out.set(k, v));
    return new Response(res.body, { status: res.status, headers: out });
  },
};
