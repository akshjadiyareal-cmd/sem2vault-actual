// Server code for Sem II Vault. The website files are in /public.
// Prices live here, on the server, so a visitor cannot change them. Amounts are in paise.
const PLANS = {
  monthly:  { name: 'Monthly Pass',        amount: 19900,  days: 30 },
  semester: { name: 'Semester Pass',       amount: 79900,  days: 182 },
  yearly:   { name: 'Yearly Pass',         amount: 129900, days: 365 },
  single:   { name: 'Single Subject Pass', amount: 29900,  days: 180 }
};
const SUBJECTS = ['java', 'dd', 'dms', 'la', 'mech', 'eee'];
const NEEDED = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'SUPABASE_URL', 'SUPABASE_SECRET_KEY'];

const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
class Fail extends Error { constructor(status, message) { super(message); this.status = status; } }

async function hmac(secret, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(text));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const base = env => env.SUPABASE_URL.trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');

async function db(env, path, init = {}) {
  const key = env.SUPABASE_SECRET_KEY.trim();
  const headers = { apikey: key, 'content-type': 'application/json', prefer: 'return=representation' };
  if (key.startsWith('eyJ')) headers.authorization = 'Bearer ' + key; // older service_role keys
  const r = await fetch(base(env) + '/rest/v1/' + path, { ...init, headers });
  if (!r.ok) { console.log('database', r.status, await r.text()); throw new Fail(502, `The database refused the request (error ${r.status}).`); }
  return r.json();
}

async function razorpay(env, path, body) {
  const r = await fetch('https://api.razorpay.com/v1/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Basic ' + btoa(env.RAZORPAY_KEY_ID.trim() + ':' + env.RAZORPAY_KEY_SECRET.trim()), 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!r.ok) { console.log('razorpay', r.status, await r.text()); throw new Fail(502, `Razorpay refused the request (error ${r.status}).`); }
  return r.json();
}

// Who is asking? Supabase checks the sign-in token.
async function signedIn(request, env) {
  const auth = request.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) throw new Fail(401, 'Please sign in first.');
  const r = await fetch(base(env) + '/auth/v1/user', { headers: { apikey: env.SUPABASE_SECRET_KEY.trim(), authorization: auth } });
  if (!r.ok) throw new Fail(401, 'Please sign in again.');
  return r.json();
}

// Marks an order as paid exactly once, however many times it is reported.
async function activate(env, row, paymentId) {
  if (row.status === 'paid') return row;
  const plan = PLANS[row.plan];
  const now = new Date();
  // Buying again while a pass is running adds the days to the end of it.
  const running = await db(env, `payments?user_id=eq.${row.user_id}&plan=eq.${row.plan}&status=eq.paid` +
    (row.subject ? `&subject=eq.${row.subject}` : '') + `&expires_at=gt.${now.toISOString()}&select=expires_at&order=expires_at.desc&limit=1`);
  const from = running.length ? new Date(running[0].expires_at) : now;
  const expires = new Date(from.getTime() + plan.days * 86400000).toISOString();
  const done = await db(env, `payments?order_id=eq.${encodeURIComponent(row.order_id)}&status=eq.created`, {
    method: 'PATCH', body: JSON.stringify({ status: 'paid', payment_id: paymentId, paid_at: now.toISOString(), expires_at: expires })
  });
  return done[0] || (await db(env, `payments?order_id=eq.${encodeURIComponent(row.order_id)}&select=*`))[0];
}

const findOrder = async (env, id) => (await db(env, `payments?order_id=eq.${encodeURIComponent(id)}&select=*`))[0];

async function createOrder(request, env) {
  const user = await signedIn(request, env);
  const { plan, subject } = await request.json().catch(() => ({}));
  if (!Object.hasOwn(PLANS, plan)) throw new Fail(400, 'Unknown pass.');
  if (plan === 'single' && !SUBJECTS.includes(subject)) throw new Fail(400, 'Choose a subject.');
  const chosen = plan === 'single' ? subject : null;
  const order = await razorpay(env, 'orders', { amount: PLANS[plan].amount, currency: 'INR', notes: { user_id: user.id, plan, subject: chosen || '' } });
  await db(env, 'payments', { method: 'POST', body: JSON.stringify({ order_id: order.id, user_id: user.id, plan, subject: chosen, amount: order.amount }) });
  return json({ key: env.RAZORPAY_KEY_ID.trim(), order_id: order.id, amount: order.amount, name: PLANS[plan].name });
}

// Called by the website right after checkout.
async function verify(request, env) {
  const user = await signedIn(request, env);
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = await request.json().catch(() => ({}));
  const expected = await hmac(env.RAZORPAY_KEY_SECRET.trim(), `${orderId}|${paymentId}`);
  if (!same(expected, signature)) throw new Fail(400, 'The payment could not be verified.');
  const row = await findOrder(env, orderId);
  if (!row || row.user_id !== user.id) throw new Fail(404, 'Order not found.');
  if (row.status !== 'paid') {
    let payment = await razorpay(env, 'payments/' + encodeURIComponent(paymentId));
    if (payment.order_id !== orderId || payment.amount !== row.amount) throw new Fail(400, 'The payment does not match the order.');
    if (payment.status === 'authorized') payment = await razorpay(env, `payments/${encodeURIComponent(paymentId)}/capture`, { amount: row.amount, currency: 'INR' });
    if (payment.status !== 'captured') throw new Fail(409, 'The payment is not complete yet.');
  }
  const paid = await activate(env, row, paymentId);
  return json({ plan: paid.plan, subject: paid.subject, expires_at: paid.expires_at });
}

// Asks Razorpay what happened to this buyer's unfinished orders, and unlocks any that were paid.
async function check(request, env) {
  const user = await signedIn(request, env);
  const rows = await db(env, `payments?user_id=eq.${user.id}&status=eq.created&select=*&order=created_at.desc&limit=5`);
  let unlocked = 0;
  const seen = [];
  for (const row of rows) {
    const list = (await razorpay(env, `orders/${encodeURIComponent(row.order_id)}/payments`)).items || [];
    let payment = list.find(p => p.status === 'captured') || list.find(p => p.status === 'authorized');
    seen.push(...list.map(p => p.status));
    if (!payment || payment.amount !== row.amount) continue;
    if (payment.status === 'authorized') payment = await razorpay(env, `payments/${encodeURIComponent(payment.id)}/capture`, { amount: row.amount, currency: 'INR' });
    if (payment.status !== 'captured') continue;
    await activate(env, row, payment.id);
    unlocked++;
  }
  return json({ orders: rows.length, unlocked, seen });
}

// Called by Razorpay itself, so a pass still unlocks if the buyer closes the tab.
async function webhook(request, env) {
  if (!env.RAZORPAY_WEBHOOK_SECRET) throw new Fail(503, 'Webhook is not set up.');
  const body = await request.text();
  const expected = await hmac(env.RAZORPAY_WEBHOOK_SECRET.trim(), body);
  if (!same(expected, request.headers.get('x-razorpay-signature'))) throw new Fail(400, 'Bad signature.');
  const event = JSON.parse(body);
  const payment = event.payload?.payment?.entity;
  if (event.event === 'payment.captured' && payment?.order_id) {
    const row = await findOrder(env, payment.order_id);
    if (row && payment.amount === row.amount) await activate(env, row, payment.id);
  }
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      if (pathname === '/api/status') {
        // Reports only whether each value exists, never the value itself.
        const found = Object.fromEntries([...NEEDED, 'RAZORPAY_WEBHOOK_SECRET'].map(k => [k, Boolean(env[k])]));
        const ready = NEEDED.every(k => env[k]);
        return json({ ...found, ready, mode: !ready ? null : env.RAZORPAY_KEY_ID.trim().startsWith('rzp_live_') ? 'live' : 'test' });
      }
      const route = { '/api/order': createOrder, '/api/verify': verify, '/api/check': check, '/api/webhook': webhook }[pathname];
      if (!route || request.method !== 'POST') throw new Fail(404, 'Not found');
      if (!NEEDED.every(k => env[k])) throw new Fail(503, 'Payments are not set up.');
      return await route(request, env);
    } catch (e) {
      if (!(e instanceof Fail)) console.log('error', e && e.stack || e);
      return json({ error: e instanceof Fail ? e.message : 'Something went wrong.' }, e.status || 500);
    }
  }
};
