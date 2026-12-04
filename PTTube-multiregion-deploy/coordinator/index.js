// PTTube multi-region coordinator (Cloudflare Worker, no dependencies).
//
// It does NOT extract anything itself. Each regional Worker runs the normal PTTube worker.js unchanged.
// The coordinator:
//   1. sends metadata/extraction requests to a preferred region and fails over to the others,
//   2. rewrites the /api/proxy URLs in /api/streams so they carry &r=<region>,
//   3. sends /api/proxy back to THAT region (signed googlevideo URLs are bound to the egress that made them).
//
// Config (Worker variables / secrets):
//   REGION_WORKER_1 = https://pttube-extractor-east.<you>.workers.dev      (id defaults to "east")
//   REGION_WORKER_2 = https://pttube-extractor-europe.<you>.workers.dev    (id defaults to "europe")
//   REGION_WORKER_3..8 optional (ids default to r3..r8; override with REGION_ID_n)
//   TOKEN        (secret, optional) token the page sends as ?k=   -> protects the coordinator
//   REGION_TOKEN (secret, optional) token the regional Workers expect as ?k= (their own TOKEN value)
//   HEDGE_MS, ATTEMPT_MS (optional, milliseconds)
//
// Extra endpoints:  /api/ping  (coordinator only, cheap)   /api/health[?id=VIDEO]  (real extraction + media test per region)
// Pin a request to one region for testing by adding &r=east or &r=europe (no failover when pinned).

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,HEAD,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,range,if-range',
  'access-control-expose-headers': 'content-length,content-range,accept-ranges,etag,last-modified,x-pt-region,x-pt-coordinator-colo,x-pt-colo,x-pt-upstream-status,x-pt-upstream-content-type,x-pt-refreshed,x-pt-stale,x-pt-cache'
};

const DOWN = new Map();          // region id -> timestamp until which it is tried last (per isolate, best effort)
const DOWN_MS = 30000;
const DEFAULT_IDS = ['east', 'europe'];
const dec = (buf) => new TextDecoder().decode(buf);
const jres = (code, obj, extra = {}) => new Response(JSON.stringify(obj), {
  status: code, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra }
});

function regionsOf(env) {
  const out = [];
  for (let n = 1; n <= 8; n++) {
    const url = env['REGION_WORKER_' + n];
    if (!url) continue;
    const id = String(env['REGION_ID_' + n] || DEFAULT_IDS[n - 1] || 'r' + n).toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (id && !out.some((r) => r.id === id)) out.push({ id, url: String(url).replace(/\/+$/, '') });
  }
  return out;
}

function orderFor(all, req, pin) {
  if (pin) return all.filter((r) => r.id === pin);
  const list = [...all];
  const cont = req.cf && req.cf.continent;
  if (cont === 'EU' || cont === 'AF') list.sort((a, b) => (b.id === 'europe') - (a.id === 'europe'));
  const now = Date.now();
  return [...list.filter((r) => !(DOWN.get(r.id) > now)), ...list.filter((r) => DOWN.get(r.id) > now)];
}

const markDown = (id) => DOWN.set(id, Date.now() + DOWN_MS);
// Platform-level failure (not a normal PTTube JSON error such as a 502 "YouTube is bot-checking this location").
const platformFail = (status) => status === 500 || status === 503 || status === 504 || (status >= 520 && status <= 530);

function target(region, u, env) {
  const p = new URLSearchParams(u.search);
  p.delete('r'); p.delete('k');
  if (env.REGION_TOKEN) p.set('k', env.REGION_TOKEN);
  return region.url + u.pathname + '?' + p.toString();
}

async function fetchBuffered(url, init, ms, outer) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  if (outer) outer.addEventListener('abort', () => ac.abort());
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    const buf = await res.arrayBuffer();
    return { status: res.status, headers: res.headers, buf };
  } finally { clearTimeout(t); }
}

// Start the first region; if it fails (or is silent for hedgeMs) start the next one. First acceptable answer wins.
function race(order, run, ok, hedgeMs) {
  return new Promise((resolve) => {
    let next = 0, pending = 0, done = false, timer = null;
    const acs = [], fails = [];
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
    const fail = (region, msg, r) => {
      fails.push({ region: region.id, error: msg });
      if (next >= order.length && pending === 0) finish({ region: null, r: null, fails });
      else launch();
    };
    const launch = () => {
      if (done || next >= order.length) return;
      clearTimeout(timer);
      const region = order[next++]; pending++;
      if (next < order.length) timer = setTimeout(launch, hedgeMs);
      const ac = new AbortController(); acs.push(ac);
      run(region, ac.signal).then((r) => {
        pending--; if (done) return;
        if (ok(r)) { for (const c of acs) if (c !== ac) c.abort(); DOWN.delete(region.id); finish({ region, r, fails }); return; }
        if (platformFail(r.status)) markDown(region.id);
        let msg = 'HTTP ' + r.status;
        try { const j = JSON.parse(dec(r.buf)); if (j && j.error) msg += ': ' + String(j.error).slice(0, 300); } catch (e) { /* not json */ }
        fail(region, msg, r);
      }, (e) => {
        pending--; if (done) return;
        markDown(region.id);
        fail(region, String((e && e.message) || e));
      });
    };
    if (!order.length) finish({ region: null, r: null, fails }); else launch();
  });
}

const passHeaders = (src, names) => {
  const h = new Headers();
  for (const k of names) { const v = src.get(k); if (v) h.set(k, v); }
  for (const [k, v] of src.entries()) if (k.startsWith('x-pt-')) h.set(k, v);
  return h;
};

function rewriteStreams(obj, region, env) {
  const fix = (x) => {
    if (typeof x !== 'string' || !x.startsWith('/api/proxy?')) return x;
    const u = new URL(x, 'https://x.invalid');
    u.searchParams.delete('k');
    u.searchParams.set('r', region.id);                 // region affinity travels inside the URL
    if (env.TOKEN) u.searchParams.set('k', env.TOKEN);  // browsers get the coordinator token, never REGION_TOKEN
    return u.pathname + u.search;
  };
  obj.video = (obj.video || []).map((v) => ({ ...v, url: fix(v.url) }));
  if (obj.audio) obj.audio = fix(obj.audio);
  obj.region = region.id;
  return obj;
}

// Sequential: used for /api/proxy and /api/download (body is streamed through, not buffered).
async function media(req, u, env, order, pinned) {
  const tried = [];
  const headerMs = +env.ATTEMPT_MS || 15000;
  for (let i = 0; i < order.length; i++) {
    const region = order[i];
    const h = {};
    for (const k of ['range', 'if-range']) { const v = req.headers.get(k); if (v) h[k] = v; }
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), headerMs);
    try {
      const res = await fetch(target(region, u, env), { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers: h, signal: ac.signal });
      clearTimeout(t);
      if (res.status >= 500 && !pinned && i < order.length - 1) {
        if (platformFail(res.status)) markDown(region.id);
        tried.push({ region: region.id, error: 'HTTP ' + res.status });
        try { if (res.body) await res.body.cancel(); } catch (e) { /* ignore */ }
        continue;
      }
      const out = passHeaders(res.headers, ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'cache-control', 'content-disposition']);
      out.set('x-pt-region', region.id);
      return new Response(req.method === 'HEAD' || res.status === 204 || res.status === 304 ? null : res.body, { status: res.status, headers: out });
    } catch (e) {
      clearTimeout(t);
      markDown(region.id);
      tried.push({ region: region.id, error: String((e && e.message) || e) });
    }
  }
  return jres(502, { error: 'region_unavailable', hint: 'retry the stream request to get a fresh URL from a working region', tried });
}

async function buffered(req, u, env, order, isStreams) {
  const post = req.method === 'POST';
  const body = post ? await req.text() : undefined;
  const init = post ? { method: 'POST', headers: { 'content-type': req.headers.get('content-type') || 'application/json' }, body } : { method: 'GET' };
  const attemptMs = +env.ATTEMPT_MS || 17000;
  const hedgeMs = +env.HEDGE_MS || (isStreams ? 7000 : 5000);
  const run = (region, signal) => fetchBuffered(target(region, u, env), init, attemptMs, signal);
  const final = (r) => r.status < 500 && r.status !== 429;
  const ok = isStreams ? (r) => {
    if (r.status !== 200) return final(r);
    try { r.obj = JSON.parse(dec(r.buf)); return !!((r.obj.video && r.obj.video.length) || r.obj.audio); } catch (e) { return false; }
  } : final;
  const w = await race(order, run, ok, hedgeMs);
  if (!w.region) return jres(502, { error: 'all regions failed', regions: w.fails });
  const { region, r } = w;
  const h = passHeaders(r.headers, ['content-type']);
  h.set('cache-control', 'no-store');
  h.set('x-pt-region', region.id);
  if (isStreams && r.status === 200) return jres(200, rewriteStreams(r.obj, region, env), { 'x-pt-region': region.id });
  return new Response(r.buf, { status: r.status, headers: h });
}

async function health(u, env, all) {
  const id = u.searchParams.get('id') || 'HwAPLk_sQ3w';
  const k = env.REGION_TOKEN ? '&k=' + encodeURIComponent(env.REGION_TOKEN) : '';
  const rows = await Promise.all(all.map(async (region) => {
    const row = { id: region.id, ok: false };
    let t = Date.now();
    try {
      const p = await fetchBuffered(region.url + '/api/ping?x=1' + k, {}, 8000);
      row.ping = p.status; row.pingMs = Date.now() - t; row.colo = p.headers.get('x-pt-colo') || '?';
    } catch (e) { row.ping = 'error: ' + String((e && e.message) || e); }
    try {
      t = Date.now();
      const s = await fetchBuffered(region.url + '/api/streams?id=' + encodeURIComponent(id) + '&fresh=1' + k, {}, 22000);
      row.streams = s.status; row.streamsMs = Date.now() - t;
      let d = null; try { d = JSON.parse(dec(s.buf)); } catch (e) { /* ignore */ }
      if (s.status !== 200) row.error = (d && d.error) ? String(d.error).slice(0, 300) : 'HTTP ' + s.status;
      else {
        row.video = (d.video || []).length; row.audio = !!d.audio; row.client = d.extractionClient || '?';
        const cand = ((d.video || [])[0] || {}).url || d.audio;
        if (cand) {
          const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 12000);
          try {
            const m = await fetch(region.url + cand, { headers: { range: 'bytes=0-0' }, signal: ac.signal });
            row.media = m.status; row.mediaType = m.headers.get('content-type') || 'n/a';
            try { if (m.body) await m.body.cancel(); } catch (e) { /* ignore */ }
          } finally { clearTimeout(tm); }
        }
      }
    } catch (e) { row.error = String((e && e.message) || e); }
    row.ok = row.streams === 200 && (row.media === 200 || row.media === 206);
    if (row.ok) DOWN.delete(region.id);
    return row;
  }));
  return jres(200, { video: id, healthy: rows.filter((r) => r.ok).length + '/' + rows.length, regions: rows });
}

async function route(req, env) {
  const u = new URL(req.url);
  if (!u.pathname.startsWith('/api/')) return new Response('PTTube coordinator. API only: /api/*', { status: 404 });
  if (env.TOKEN && u.searchParams.get('k') !== env.TOKEN) return jres(401, { error: 'bad or missing access token' });
  const all = regionsOf(env);
  if (!all.length) return jres(500, { error: 'no REGION_WORKER_n variables configured' });
  const pin = (u.searchParams.get('r') || '').toLowerCase();
  if (pin && !all.some((r) => r.id === pin)) return jres(400, { error: 'unknown region', regions: all.map((r) => r.id) });
  const p = u.pathname;
  if (p === '/api/ping') return jres(200, { ok: true, coordinator: true, regions: all.map((r) => ({ id: r.id, recentlyFailed: DOWN.get(r.id) > Date.now() })) });
  if (p === '/api/health') return health(u, env, all);
  const order = orderFor(all, req, pin);
  if (p === '/api/proxy') return media(req, u, env, order, !!pin);   // pinned by &r= from /api/streams
  if (p === '/api/download') return media(req, u, env, order, !!pin);
  return buffered(req, u, env, order, p === '/api/streams');
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    let res;
    try { res = await route(req, env); }
    catch (e) { res = jres(502, { error: 'coordinator error: ' + String((e && e.message) || e) }); }
    const h = new Headers(res.headers);
    for (const k in CORS) h.set(k, CORS[k]);
    h.set('x-pt-coordinator-colo', (req.cf && req.cf.colo) || '?');
    return new Response(res.body, { status: res.status, headers: h });
  }
};
