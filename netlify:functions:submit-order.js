// netlify/functions/submit-order.js
// Handles: Orders → Google Sheets + Meta CAPI + TikTok CAPI

const https = require('https');
const crypto = require('crypto');

/* ── Helper: SHA-256 hash for PII data (Meta requirement) ── */
function sha256(value) {
  if (!value) return '';
  return crypto.createHash('sha256').update(value.trim().toLowerCase()).digest('hex');
}

/* ── Helper: HTTP POST (native Node https, no extra deps) ── */
function httpPost(hostname, path, headers, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(
      { hostname, path, method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(data) } },
      (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve({ status: res.statusCode, body: raw }));
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

/* ── Google Sheets via Apps Script Web App ── */
async function sendToGoogleSheets(order) {
  const SHEETS_URL = process.env.GOOGLE_SHEETS_WEBHOOK_URL; // set in Netlify env vars
  if (!SHEETS_URL) { console.warn('GOOGLE_SHEETS_WEBHOOK_URL not set'); return; }

  const url = new URL(SHEETS_URL);
  const body = JSON.stringify(order);

  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => { let d=''; res.on('data', c=>d+=c); res.on('end', ()=>resolve(d)); }
    );
    req.on('error', (e) => { console.error('Sheets error:', e); resolve(null); });
    req.write(body);
    req.end();
  });
}

/* ── Meta Conversion API ── */
async function sendMetaCAPI(order) {
  const PIXEL_ID    = process.env.META_PIXEL_ID;
  const ACCESS_TOKEN = process.env.META_CAPI_TOKEN;
  if (!PIXEL_ID || !ACCESS_TOKEN) { console.warn('Meta CAPI env vars not set'); return; }

  const isPurchase = order.status === 'purchase';
  const eventName  = isPurchase ? 'Purchase' : order.status === 'abandoned' ? 'InitiateCheckout' : 'Lead';

  const payload = {
    data: [{
      event_name      : eventName,
      event_time      : Math.floor(Date.now() / 1000),
      event_id        : order.eventId || ('ev_' + Date.now()),
      event_source_url: order.pageUrl || 'https://your-site.netlify.app',
      action_source   : 'website',
      user_data: {
        ph: [sha256(order.phone)],  // hashed phone
        client_user_agent: order.userAgent || '',
      },
      custom_data: {
        currency    : 'DZD',
        value       : 0, /* ضع السعر هنا */
        content_name: 'LBC Product',
        city        : order.city,
      },
    }],
    // test_event_code: 'TEST12345',  /* ← فعّلها أثناء الاختبار فقط */
  };

  try {
    const result = await httpPost(
      'graph.facebook.com',
      `/v19.0/${PIXEL_ID}/events?access_token=${ACCESS_TOKEN}`,
      { 'Content-Type': 'application/json' },
      payload
    );
    console.log('Meta CAPI response:', result.status, result.body);
  } catch (err) {
    console.error('Meta CAPI error:', err);
  }
}

/* ── TikTok Events API ── */
async function sendTikTokCAPI(order) {
  const PIXEL_ID    = process.env.TIKTOK_PIXEL_ID;
  const ACCESS_TOKEN = process.env.TIKTOK_CAPI_TOKEN;
  if (!PIXEL_ID || !ACCESS_TOKEN) { console.warn('TikTok CAPI env vars not set'); return; }

  const isPurchase = order.status === 'purchase';
  const eventName  = isPurchase ? 'CompletePayment' : order.status === 'abandoned' ? 'InitiateCheckout' : 'Contact';

  const payload = {
    pixel_code: PIXEL_ID,
    event     : eventName,
    event_id  : order.eventId || ('ev_' + Date.now()),
    timestamp : new Date().toISOString(),
    context: {
      user_agent: order.userAgent || '',
      page: { url: order.pageUrl || 'https://your-site.netlify.app' },
    },
    properties: {
      currency    : 'DZD',
      value       : 0, /* ضع السعر هنا */
      content_name: 'LBC Product',
    },
    user: {
      phone_number: sha256(order.phone), // hashed
    },
  };

  try {
    const result = await httpPost(
      'business-api.tiktok.com',
      '/open_api/v1.3/event/track/',
      { 'Content-Type': 'application/json', 'Access-Token': ACCESS_TOKEN },
      payload
    );
    console.log('TikTok CAPI response:', result.status, result.body);
  } catch (err) {
    console.error('TikTok CAPI error:', err);
  }
}

/* ══════════════════════════════════
   MAIN HANDLER
══════════════════════════════════ */
exports.handler = async (event) => {
  // CORS headers
  const headers = {
    'Access-Control-Allow-Origin' : '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type'                : 'application/json',
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }

  let order;
  try {
    order = JSON.parse(event.body);
  } catch {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid JSON' }) };
  }

  // Add server timestamp
  order.serverTimestamp = new Date().toISOString();

  // Run all integrations in parallel
  await Promise.allSettled([
    sendToGoogleSheets(order),
    sendMetaCAPI(order),
    sendTikTokCAPI(order),
  ]);

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({ success: true, message: 'Order received successfully' }),
  };
};