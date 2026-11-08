/* ================================================================
   /api/thumbtack  (Cloudflare Pages Function)

   Thumbtack calls this URL the instant something happens on your
   Thumbtack account (self-serve webhook). It:

   NEW LEAD (NegotiationCreatedV4):
     1. Pushes an alert to your phone (Pushover): name, tappable
        number (opens Quo), project, city/ZIP, their answers.
     2. Adds them to Quo as a contact, tagged "Thumbtack lead".
     3. Sends one instant text from the Aggrepoxy Quo number.

   NEW CUSTOMER MESSAGE (MessageCreatedV4):
     Pushes an alert with their message, so a reply inside the
     Thumbtack app never sits unseen.

   Thumbtack only waits 5 seconds for a reply, so this answers
   "OK" right away and does the work in the background.

   SETUP
   Cloudflare (Workers & Pages > aggrepoxy site > Settings >
   Variables and Secrets), Production AND Preview:
     TT_WEBHOOK_KEY (Secret) any long random password you make up
     TT_TEXT        (Text)   optional custom daytime message. {first}
                             and {project} get filled in.
     TT_TEXT_NIGHT  (Text)   optional custom overnight message.
     TT_DELAY_SEC   (Text)   optional, seconds before the text goes
                             out (default 90). Keeps it from reading
                             as an instant robot reply.
     QUIET_START / QUIET_END (Text) optional, hours 0-23 Pacific
                             (default 21 and 7). Inside that window
                             Pushover alerts land silently.
   Reuses from the website lead function:
     QUO_API_KEY, QUO_FROM, TEXT_ENABLED, PUSHOVER_TOKEN, PUSHOVER_USER

   Thumbtack (thumbtack.com/pro/webhooks/list > create webhook):
     URL:   https://aggrepoxy.com/api/thumbtack
     Auth:  Basic Auth, username "thumbtack", password = TT_WEBHOOK_KEY
            (or custom header  X-Webhook-Key: <TT_WEBHOOK_KEY>)
     Events: Leads + Messages
================================================================ */

const QUO = 'https://api.quo.com/v1';

// Short acknowledgment. Jordan follows up himself with a custom reply.
const DEFAULT_TEXT =
  "Hi {first}, Jordan here with Aggrepoxy Floor Coatings. Thanks for reaching out, got your request. " +
  "Taking a look now and I'll get back to you shortly.";
const DEFAULT_TEXT_NIGHT =
  "Hi {first}, Jordan here with Aggrepoxy Floor Coatings. Thanks for reaching out, got your request. " +
  "I'll take a look and get back to you first thing in the morning.";

// Don't text the same number twice within this window (Thumbtack can resend events).
const RETEXT_AFTER_DAYS = 7;

// Cloudflare only lets background work run ~30s after a response, so the
// delay is done in short hops: each hop waits a bit, then calls this URL again.
const HOP_SEC = 20;

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!authorized(request, env)) return json({ ok: false, error: 'auth' }, 401);

  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }

  // Internal hop for the delayed text.
  if (body && body._delayedText) {
    context.waitUntil(delayedText(body._delayedText, request, env).catch(e => console.log('tt: delay threw', String(e))));
    return json({ ok: true, hop: true });
  }

  // Answer Thumbtack immediately; finish the work after.
  context.waitUntil(handle(body, env, request).catch(e => console.log('tt: handler threw', String(e))));
  return json({ ok: true });
}

// Simple check so you can open the URL in a browser and see it's live.
export async function onRequestGet() {
  return json({ ok: true, endpoint: 'thumbtack webhook' });
}

async function handle(body, env, request) {
  const event = body.event || {};
  const data = body.data || body;
  const type = String(event.eventType || body.eventType || '');

  console.log('tt: event', type, JSON.stringify(body).slice(0, 2000));

  if (/message/i.test(type) || (data.messageID && data.text !== undefined)) return handleMessage(data, env);
  if (/negotiation/i.test(type) || data.negotiationID) return handleLead(data, env, request);
  console.log('tt: ignored event type', type);
}

/* ---------------- New lead ---------------- */

async function handleLead(d, env, request) {
  const out = { contact: 'skipped', text: 'skipped' };
  const c = d.customer || {};
  const req = d.request || {};
  const loc = req.location || {};

  const first = clean(c.firstName, 40) || clean(c.displayName, 40).split(' ')[0] || 'there';
  const last = clean(c.lastName, 40);
  const fullName = [first === 'there' ? '' : first, last].filter(Boolean).join(' ') || 'Thumbtack lead';
  const phone = toE164(c.phone);
  const project = clean(req.category && req.category.name, 60) || 'your floor project';
  const place = [clean(loc.city, 40), clean(loc.zipCode, 10)].filter(Boolean).join(' ');
  const description = clean(req.description, 400);
  const answers = (Array.isArray(req.details) ? req.details : [])
    .map(x => `${clean(x.question, 80)}: ${clean(x.answer, 120)}`)
    .filter(s => s.length > 2)
    .slice(0, 8);

  // 0. Phone alert first, so it lands fastest.
  out.push = await pushAlert(env, {
    title: 'New Thumbtack lead',
    name: fullName,
    phone,
    lines: [
      `<b>${esc(project)}</b>${place ? ' · ' + esc(place) : ''}`,
      description ? esc(description) : '',
      ...answers.map(esc),
      phone ? '' : '<i>No phone in lead.</i>',
      '<a href="https://www.thumbtack.com/pro/inbox">Reply in Thumbtack</a> (so it counts as a response)',
    ],
  });

  if (!phone) { console.log('tt: lead has no phone', d.negotiationID); return; }
  if (!env.QUO_API_KEY) { console.log('tt: QUO_API_KEY not set'); return; }
  const headers = { Authorization: env.QUO_API_KEY, 'Content-Type': 'application/json' };
  const externalId = 'tt-' + phone.slice(2);

  // 1. Contact: reuse if this Thumbtack lead already exists in Quo.
  let existing = null;
  try {
    const r = await fetch(`${QUO}/contacts?externalIds=${encodeURIComponent(externalId)}&maxResults=1`, { headers });
    if (r.ok) { const j = await r.json(); existing = (j.data || []).find(x => x.externalId === externalId) || null; }
  } catch (e) { console.log('tt: contact lookup failed', String(e)); }

  if (existing) {
    out.contact = 'exists';
  } else {
    const contact = {
      defaultFields: {
        firstName: first === 'there' ? 'Thumbtack lead' : first,
        lastName: last || null,
        company: null,
        role: ['Thumbtack lead', project, place].filter(Boolean).join(', ').slice(0, 120),
        emails: [],
        phoneNumbers: [{ name: 'mobile', value: phone }],
      },
      source: 'thumbtack',
      sourceUrl: 'https://www.thumbtack.com/pro/',
      externalId,
    };
    try {
      const r = await fetch(`${QUO}/contacts`, { method: 'POST', headers, body: JSON.stringify(contact) });
      out.contact = r.ok ? 'created' : 'error ' + r.status;
      if (!r.ok) console.log('tt: contact create failed', r.status, await r.text());
    } catch (e) { out.contact = 'error'; console.log('tt: contact create threw', String(e)); }
  }

  // 2. Acknowledgment text, sent after a short delay so it reads human.
  const recentlyTexted = existing && existing.createdAt &&
    (Date.now() - Date.parse(existing.createdAt)) < RETEXT_AFTER_DAYS * 86400000;
  if (String(env.TEXT_ENABLED || 'on').toLowerCase() === 'off') {
    out.text = 'disabled';
  } else if (recentlyTexted) {
    out.text = 'already texted';
  } else if (!env.QUO_FROM) {
    out.text = 'no QUO_FROM';
  } else {
    const night = isQuietHours(env);
    const content = ((night ? env.TT_TEXT_NIGHT : env.TT_TEXT) || (night ? DEFAULT_TEXT_NIGHT : DEFAULT_TEXT))
      .replace(/\{first\}/g, first)
      .replace(/\{project\}/g, project.toLowerCase());
    const delay = Math.max(0, Math.min(600, Number(env.TT_DELAY_SEC ?? 90) || 0));
    out.text = 'scheduled ' + delay + 's';
    console.log('tt: lead', d.negotiationID, externalId, out.contact, out.text, 'push', out.push);
    return delayedText({ phone, content, sendAt: Date.now() + delay * 1000 }, request, env);
  }

  console.log('tt: lead', d.negotiationID, externalId, out.contact, out.text, 'push', out.push);
}

// Waits up to HOP_SEC, then either sends the text or hands off to the next hop.
async function delayedText(job, request, env) {
  const left = job.sendAt - Date.now();
  if (left > 1000) {
    await sleep(Math.min(left, HOP_SEC * 1000));
    if (job.sendAt - Date.now() > 1000) {
      const base = env.SELF_URL || new URL(request.url).origin;
      try {
        const r = await fetch(base + '/api/thumbtack', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Webhook-Key': env.TT_WEBHOOK_KEY },
          body: JSON.stringify({ _delayedText: job }),
        });
        if (r.ok) return;
        console.log('tt: hop failed', r.status, 'sending now');
      } catch (e) { console.log('tt: hop threw', String(e), 'sending now'); }
      // Hop failed: send now rather than drop the text.
    }
  }
  return sendText(job, env);
}

async function sendText({ phone, content }, env) {
  try {
    const r = await fetch(`${QUO}/messages`, {
      method: 'POST',
      headers: { Authorization: env.QUO_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, from: env.QUO_FROM, to: [phone] }),
    });
    if (!r.ok) console.log('tt: text failed', r.status, await r.text());
    else console.log('tt: text sent', phone.slice(-4));
  } catch (e) { console.log('tt: text threw', String(e)); }
}

const sleep = ms => new Promise(res => setTimeout(res, ms));

// 9pm to 7am Pacific by default.
function isQuietHours(env) {
  const start = Number(env.QUIET_START ?? 21), end = Number(env.QUIET_END ?? 7);
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
  return start > end ? (h >= start || h < end) : (h >= start && h < end);
}

/* ---------------- New message in Thumbtack inbox ---------------- */

async function handleMessage(d, env) {
  // Only alert on messages from the customer, not your own replies.
  const from = String(d.from || d.sender || '').toLowerCase();
  if (from && from !== 'customer') return;

  const c = d.customer || {};
  const name = clean(c.displayName || [c.firstName, c.lastName].filter(Boolean).join(' '), 60) || 'Thumbtack customer';
  const text = clean(d.text, 600) || '<i>(attachment)</i>';

  const push = await pushAlert(env, {
    title: 'Thumbtack message',
    name,
    phone: toE164(c.phone),
    lines: [esc(text), '<i>Reply in the Thumbtack app or text them from Quo.</i>'],
    url: 'https://www.thumbtack.com/pro/inbox',
    urlTitle: 'Open Thumbtack inbox',
  });
  console.log('tt: message', d.negotiationID, 'push', push);
}

/* ---------------- Helpers ---------------- */

// Pushover alert: name, tappable number (opens Quo), details.
async function pushAlert(env, { title, name, phone, lines, url, urlTitle }) {
  if (!env.PUSHOVER_TOKEN || !env.PUSHOVER_USER) return 'not configured';
  let call = url, callTitle = urlTitle, numberLine = '';
  if (phone) {
    const pretty = `(${phone.slice(2, 5)}) ${phone.slice(5, 8)}-${phone.slice(8)}`;
    const fromNum = String(env.QUO_FROM || '').replace(/\D/g, '').slice(-10);
    const dial = `openphone://dial?number=${encodeURIComponent(phone)}`;
    numberLine = `<a href="${dial}">${pretty}</a>`;
    if (!call) {
      call = dial + (fromNum ? `&from=${fromNum}` : '') + '&action=call';
      callTitle = `Call ${pretty} in Quo`;
    }
  }
  const message = [`<b>${esc(name)}</b>`, numberLine, ...lines].filter(Boolean).join('\n').slice(0, 1024);
  const form = new URLSearchParams({
    token: env.PUSHOVER_TOKEN,
    user: env.PUSHOVER_USER,
    title,
    message,
    html: '1',
    // Overnight: silent (no sound/vibration). Daytime: high priority.
    priority: isQuietHours(env) ? '-1' : '1',
  });
  if (call) { form.set('url', call); form.set('url_title', callTitle || 'Open'); }
  try {
    const r = await fetch('https://api.pushover.net/1/messages.json', { method: 'POST', body: form });
    if (!r.ok) { console.log('tt: pushover failed', r.status, await r.text()); return 'error ' + r.status; }
    return 'sent';
  } catch (e) { console.log('tt: pushover threw', String(e)); return 'error'; }
}

// Accepts Basic Auth (any username, password = key), X-Webhook-Key header, or ?key= in the URL.
function authorized(request, env) {
  const key = env.TT_WEBHOOK_KEY;
  if (!key) { console.log('tt: TT_WEBHOOK_KEY not set, rejecting'); return false; }
  const h = request.headers;
  if (h.get('X-Webhook-Key') === key) return true;
  const auth = h.get('Authorization') || '';
  if (auth.startsWith('Basic ')) {
    try {
      const decoded = atob(auth.slice(6));
      if (decoded.slice(decoded.indexOf(':') + 1) === key) return true;
    } catch (e) {}
  }
  if (new URL(request.url).searchParams.get('key') === key) return true;
  return false;
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// US/Canada numbers only, valid area code and exchange.
function toE164(raw) {
  let n = String(raw || '').replace(/\D/g, '');
  if (n.length === 11 && n[0] === '1') n = n.slice(1);
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(n)) return null;
  return '+1' + n;
}

function clean(v, max) {
  return String(v || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
