// Server code for Sem II Vault. The website files are in /public.
const NEEDED = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'SUPABASE_URL', 'SUPABASE_SECRET_KEY'];

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/status') {
      // Reports only whether each value exists, never the value itself.
      return Response.json(Object.fromEntries(NEEDED.map(k => [k, Boolean(env[k])])));
    }
    if (pathname.startsWith('/api/')) return Response.json({ error: 'Not found' }, { status: 404 });
    return env.ASSETS.fetch(request);
  }
};
