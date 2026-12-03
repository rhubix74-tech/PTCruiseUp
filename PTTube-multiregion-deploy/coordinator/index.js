// PTTube built-in fetcher as a Cloudflare Worker (no dependencies).
// Static page is served from ./public (see wrangler.jsonc); this handles /api/*.
//   /api/ping
//   /api/search?q=...                 -> [{id,title,author,dur,thumb}]
//   /api/search?q=...&type=channel   -> [{t:'c',id,title,handle,subs,avatar,desc}]  (find channels)
//   /api/channel?id=UC..|h=@handle&tab=home|videos|shorts|live|playlists|posts|search[&p=][&sp=][&q=][&c=]
//                                     -> {id,tab,channel?,tabs?,sp?,items,next,sorts}  (channel viewer)
//   /api/playlist?id=PL..[&c=]        -> {id,title,items,next}
//   /api/related?id=...               -> [{id,title,author,dur,thumb}]  (feed: videos related to id)
//   /api/pub?id=...                   -> same shape, via public Piped/Invidious servers queried from the Worker
//   /api/comments?id=...[&c=token]    -> {comments:[{author,text,likes,when,replies,pinned}],total,next}  (view only)
//   /api/streams?id=...               -> {title,author,dur,video:[{url,h}],audio}
//   /api/proxy?u=...                  -> streams a media URL (Range supported)
//   /api/download?id=...&type=mp3|mp4 -> file download (audio is saved as .m4a; Workers can't run ffmpeg)
// Set a private access token:  npx wrangler secret put TOKEN
// The page sends it as ?k=<token>. If TOKEN is unset, the API is open to anyone with the URL.

const ANDROID = { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 30, hl: 'en', gl: 'US' };
const ANDROID_UA = 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip';
const WEB = { clientName: 'WEB', clientVersion: '2.20261002.01.00', hl: 'en', gl: 'US', platform: 'DESKTOP', osName: 'Windows', osVersion: '10.0' };
const IT = 'https://www.youtube.com/youtubei/v1';
const MWEB_UA = 'Mozilla/5.0 (iPad; CPU OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1,gzip(gfe)';
const MWEB = {
  clientName: 'MWEB',
  clientVersion: '2.20260909.04.00',
  userAgent: MWEB_UA,
  osName: 'iPad',
  osVersion: '16_7_10',
  platform: 'TABLET',
  hl: 'en',
  gl: 'US'
};


const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const YT_TIMEOUT = 9000;

// tries = 2 by default: one retry on a network error, timeout, 429 or 5xx (these are usually transient on shared IPs).
async function innertube(endpoint, body, client, ua, tries = 2) {
  const userAgent = ua || 'Mozilla/5.0';
  const clientContext = (client.clientName === 'WEB' || client.clientName === 'MWEB')
    ? { ...client, userAgent } : client;
  const headers = {
    'content-type': 'application/json',
    'user-agent': userAgent,
    'accept-language': 'en-US,en'
  };
  if (client.clientName === 'WEB' || client.clientName === 'MWEB') {
    headers['x-youtube-client-name'] = client.clientName === 'MWEB' ? '2' : '1';
    headers['x-youtube-client-version'] = client.clientVersion;
    headers.origin = client.clientName === 'MWEB' ? 'https://m.youtube.com' : 'https://www.youtube.com';
    headers.referer = client.clientName === 'MWEB' ? 'https://m.youtube.com/' : 'https://www.youtube.com/';
  }
  const payload = JSON.stringify({ context: (client.clientName === 'TVHTML5_SIMPLY_EMBEDDED_PLAYER' || client.clientName === 'WEB_EMBEDDED_PLAYER') ? { client, thirdParty: { embedUrl: 'https://www.youtube.com/' } } : { client: clientContext }, ...body });
  let last;
  for (let a = 0; a < tries; a++) {
    try {
      const r = await fetch(`${IT}/${endpoint}?prettyPrint=false`, { method: 'POST', headers, body: payload, signal: AbortSignal.timeout(YT_TIMEOUT) });
      if (r.ok) return await r.json();
      last = new Error('YouTube answered ' + r.status);
      if (!(r.status === 429 || r.status >= 500)) throw last;   // 4xx (except 429) will not improve on retry
    } catch (e) {
      last = e;
      if (e === last && /^YouTube answered 4(?!29)/.test(String(e.message))) throw e;
      if (e && e.name === 'TimeoutError') last = new Error('YouTube did not answer within ' + YT_TIMEOUT / 1000 + 's');
    }
    if (a < tries - 1) await sleep(300 * (a + 1));
  }
  throw last;
}

const text = (o) => (o && (o.simpleText || (o.runs || []).map((x) => x.text).join(''))) || '';
const secs = (s) => (s || '').split(':').reverse().reduce((a, v, i) => a + (+v || 0) * 60 ** i, 0);

async function search(q, type) {
  if (type === 'channel') return parseItems(await innertube('search', { query: q, params: 'EgIQAg%3D%3D' }, WEB)).items.filter((i) => i.t === 'c').slice(0, 30);
  // Unfiltered search: videos, channels and a shorts shelf together. Playlists/posts are dropped.
  const d = await innertube('search', { query: q }, WEB);
  const out = []; let chans = 0;
  for (const i of parseItems(d).items) {
    if (i.t === 'v') out.push({ ...i, thumb: `https://i.ytimg.com/vi/${i.id}/mqdefault.jpg` });
    else if (i.t === 'c' && chans < 5) { chans++; out.push(i); }
  }
  return out;
}


// ---- Comments (view only): WEB client `next` -> comment-section continuation -> parsed comments. ----
const tokenIn = (n) => {
  if (!n || typeof n !== 'object') return '';
  if (n.continuationCommand && n.continuationCommand.token) return n.continuationCommand.token;
  for (const k in n) { const r = tokenIn(n[k]); if (r) return r; }
  return '';
};
const commentSectionToken = (n) => {
  if (!n || typeof n !== 'object') return '';
  if (n.sectionIdentifier === 'comment-item-section') { const t = tokenIn(n.contents); if (t) return t; }
  for (const k in n) { const r = commentSectionToken(n[k]); if (r) return r; }
  return '';
};
function parseComments(d) {
  const ents = {};
  const muts = (((d.frameworkUpdates || {}).entityBatchUpdate || {}).mutations) || [];
  for (const m of muts) { const p = m.payload && m.payload.commentEntityPayload; if (p) ents[m.entityKey || p.key] = p; }
  const out = []; let total = '', next = '';
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.commentsHeaderRenderer) total = text(n.commentsHeaderRenderer.countText) || text(n.commentsHeaderRenderer.commentsCount) || total;
    if (Array.isArray(n.continuationItems)) {
      const last = n.continuationItems[n.continuationItems.length - 1];
      if (last && last.continuationItemRenderer) next = tokenIn(last.continuationItemRenderer) || next;
    }
    if (n.commentThreadRenderer) {
      const t = n.commentThreadRenderer; let c = null;
      const vm = t.commentViewModel && (t.commentViewModel.commentViewModel || t.commentViewModel);
      if (vm && vm.commentKey && ents[vm.commentKey]) {
        const p = ents[vm.commentKey], pr = p.properties || {}, tb = p.toolbar || {}, au = p.author || {};
        c = { id: pr.commentId || '', author: au.displayName || '', text: (pr.content && pr.content.content) || '', likes: tb.likeCountNotliked || tb.likeCountLiked || '', when: pr.publishedTime || '', replies: +tb.replyCount || 0, pinned: !!vm.pinnedText };
      } else if (t.comment && t.comment.commentRenderer) {
        const r = t.comment.commentRenderer;
        c = { id: r.commentId || '', author: text(r.authorText), text: text(r.contentText), likes: text(r.voteCount), when: text(r.publishedTimeText), replies: +r.replyCount || 0, pinned: !!r.pinnedCommentBadge };
      }
      if (c && c.text) out.push(c);
      return;
    }
    for (const k in n) walk(n[k]);
  };
  walk(d);
  return { comments: out, total, next };
}
async function comments(id, cont) {
  if (!/^[\w-]{11}$/.test(id || '')) throw new Error('bad id');
  if (!cont) {
    const d = await innertube('next', { videoId: id }, WEB);
    cont = commentSectionToken(d);
    if (!cont) throw new Error('comments are off or not offered for this video');
  }
  const r = parseComments(await innertube('next', { continuation: cont }, WEB));
  if (!r.comments.length && !r.next) throw new Error('no comments returned');
  return r;
}

// Related videos for the "Up next" feed. Uses the WEB client's `next` endpoint (same family as search).
// Handles both the older compactVideoRenderer and the newer lockupViewModel result shapes.
async function related(id) {
  if (!/^[\w-]{11}$/.test(id || '')) throw new Error('bad id');
  const d = await innertube('next', { videoId: id }, WEB);
  const out = [], seen = new Set([id]);
  const push = (v) => {
    if (!v || !/^[\w-]{11}$/.test(v.id || '') || seen.has(v.id) || !v.title) return;
    seen.add(v.id);
    out.push({ ...v, thumb: `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg` });
  };
  const badge = (o) => {
    if (!o || typeof o !== 'object') return '';
    if (o.thumbnailBadgeViewModel && typeof o.thumbnailBadgeViewModel.text === 'string') return o.thumbnailBadgeViewModel.text;
    for (const k in o) { const r = badge(o[k]); if (r) return r; }
    return '';
  };
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.compactVideoRenderer && n.compactVideoRenderer.videoId) {
      const v = n.compactVideoRenderer;
      push({ id: v.videoId, title: text(v.title), author: text(v.longBylineText || v.shortBylineText), cid: ucIn(v.longBylineText || v.shortBylineText), dur: secs(text(v.lengthText)) });
      return;
    }
    const lv = n.lockupViewModel;
    if (lv && lv.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' && lv.contentId) {
      const md = (lv.metadata && lv.metadata.lockupMetadataViewModel) || {};
      const rows = (md.metadata && md.metadata.contentMetadataViewModel && md.metadata.contentMetadataViewModel.metadataRows) || [];
      const part = rows[0] && rows[0].metadataParts && rows[0].metadataParts[0];
      push({ id: lv.contentId, title: (md.title && md.title.content) || '', author: (part && part.text && part.text.content) || '', cid: ucIn(md.metadata), dur: secs(badge(lv.contentImage)) });
      return;
    }
    for (const k in n) walk(n[k]);
  };
  walk(d);
  return out.slice(0, 30);
}


// ---------------------------------------------------------------------------------------------
// Channels: header + tabs, tab contents, in-channel search, channel search, playlist contents.
// All parsing is shape-tolerant (old *Renderer and new *ViewModel layouts) and walks the response.
// ---------------------------------------------------------------------------------------------
const UC = /^UC[\w-]{22}$/;
const ucIn = (o) => {
  if (!o || typeof o !== 'object') return '';
  if (typeof o.browseId === 'string' && UC.test(o.browseId)) return o.browseId;
  for (const k in o) { const r = ucIn(o[k]); if (r) return r; }
  return '';
};
const dig = (o, path) => path.reduce((a, k) => (a == null ? a : a[k]), o);
const imgSrc = (a) => {
  const arr = Array.isArray(a) ? a : (a && (a.thumbnails || a.sources)) || [];
  const u = arr.length ? (arr[arr.length - 1].url || '') : '';
  return u.startsWith('//') ? 'https:' + u : u;
};
const firstSources = (o) => {            // first {sources:[{url}]} or {thumbnails:[{url}]} found inside o
  if (!o || typeof o !== 'object') return '';
  if (Array.isArray(o.sources) && o.sources[0] && o.sources[0].url) return imgSrc(o.sources);
  if (Array.isArray(o.thumbnails) && o.thumbnails[0] && o.thumbnails[0].url) return imgSrc(o.thumbnails);
  for (const k in o) { const r = firstSources(o[k]); if (r) return r; }
  return '';
};
const badgeText = (o) => {
  if (!o || typeof o !== 'object') return '';
  if (o.thumbnailBadgeViewModel && typeof o.thumbnailBadgeViewModel.text === 'string') return o.thumbnailBadgeViewModel.text;
  for (const k in o) { const r = badgeText(o[k]); if (r) return r; }
  return '';
};
const partsOf = (md) => {                // every text part in a lockup's metadata rows
  const rows = dig(md, ['metadata', 'contentMetadataViewModel', 'metadataRows']) || [];
  const out = [];
  rows.forEach((r) => (r.metadataParts || []).forEach((p) => { const t = dig(p, ['text', 'content']); if (t) out.push(t); }));
  return out;
};
const contToken = (n) => {
  if (!n || typeof n !== 'object') return '';
  if (n.continuationCommand && n.continuationCommand.token) return n.continuationCommand.token;
  for (const k in n) { const r = contToken(n[k]); if (r) return r; }
  return '';
};
const isoNum = (s) => { const m = String(s || '').replace(/,/g, '').match(/\d+/); return m ? +m[0] : 0; };

// Walks any browse/continuation/search response and returns {items, next, sorts}.
// items: {t:'v'|'p'|'c'|'post', ...}  (v = video, p = playlist, c = channel)
function parseItems(d) {
  const items = [], seen = new Set(); let next = ''; const sorts = [];
  const add = (it) => { const k = it.t + ':' + (it.id || it.text); if (!k || seen.has(k)) return; seen.add(k); items.push(it); };
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    for (const key of ['videoRenderer', 'gridVideoRenderer', 'compactVideoRenderer', 'playlistVideoRenderer']) {
      const v = n[key];
      if (v && v.videoId) {
        const overlay = (v.thumbnailOverlays || []).map((o) => o.thumbnailOverlayTimeStatusRenderer).find(Boolean);
        const ot = overlay ? text(overlay.text) : '';
        const dur = v.lengthSeconds ? +v.lengthSeconds : secs(text(v.lengthText) || (/^[\d:]+$/.test(ot) ? ot : ''));
        const isShort = !!(dig(v, ['navigationEndpoint', 'reelWatchEndpoint']) || (overlay && overlay.style === 'SHORTS'));
        const live = !!((overlay && overlay.style === 'LIVE') || /LIVE/i.test(ot) || (v.badges || []).some((b) => /LIVE/i.test(JSON.stringify(b))));
        add({ t: 'v', id: v.videoId, title: text(v.title) || text(v.headline), author: text(v.ownerText || v.longBylineText || v.shortBylineText),
          cid: ucIn(v.ownerText || v.longBylineText || v.shortBylineText), dur, live, short: isShort,
          meta: [text(v.shortViewCountText) || text(v.viewCountText), text(v.publishedTimeText)].filter(Boolean).join(' · ') });
        return;
      }
    }
    const reel = n.reelItemRenderer;
    if (reel && reel.videoId) { add({ t: 'v', id: reel.videoId, title: text(reel.headline), author: '', cid: '', dur: 0, short: true, meta: text(reel.viewCountText) }); return; }
    const sl = n.shortsLockupViewModel;
    if (sl) {
      const id = dig(sl, ['onTap', 'innertubeCommand', 'reelWatchEndpoint', 'videoId']) || (String(sl.entityId || '').match(/([\w-]{11})$/) || [])[1];
      if (id) { add({ t: 'v', id, title: dig(sl, ['overlayMetadata', 'primaryText', 'content']) || '', author: '', cid: '', dur: 0, short: true, meta: dig(sl, ['overlayMetadata', 'secondaryText', 'content']) || '' }); return; }
    }
    const lv = n.lockupViewModel;
    if (lv && lv.contentId) {
      const md = dig(lv, ['metadata', 'lockupMetadataViewModel']) || {};
      const title = dig(md, ['title', 'content']) || '';
      const parts = partsOf(md);
      if (lv.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') {
        add({ t: 'v', id: lv.contentId, title, author: parts[0] || '', cid: ucIn(md.metadata), dur: secs(badgeText(lv.contentImage)), meta: parts.slice(1).join(' · ') });
        return;
      }
      if (lv.contentType === 'LOCKUP_CONTENT_TYPE_PLAYLIST' || lv.contentType === 'LOCKUP_CONTENT_TYPE_PODCAST') {
        add({ t: 'p', id: lv.contentId, title, count: badgeText(lv.contentImage), thumb: firstSources(lv.contentImage), author: parts[0] || '' });
        return;
      }
      if (lv.contentType === 'LOCKUP_CONTENT_TYPE_CHANNEL' && UC.test(lv.contentId)) {
        add({ t: 'c', id: lv.contentId, title, handle: parts.find((x) => x.startsWith('@')) || '', subs: parts.find((x) => /subscriber/i.test(x)) || '', avatar: firstSources(lv.contentImage), desc: '' });
        return;
      }
    }
    for (const key of ['playlistRenderer', 'gridPlaylistRenderer']) {
      const p = n[key];
      if (p && p.playlistId) {
        add({ t: 'p', id: p.playlistId, title: text(p.title), count: text(p.videoCountText) || text(p.videoCountShortText) || (p.videoCount ? p.videoCount + ' videos' : ''),
          thumb: firstSources(p.thumbnail || p.thumbnails || p.thumbnailRenderer), author: text(p.longBylineText || p.shortBylineText) });
        return;
      }
    }
    for (const key of ['channelRenderer', 'gridChannelRenderer']) {
      const c = n[key];
      if (c && UC.test(c.channelId || '')) {
        const sub = text(c.subscriberCountText), vids = text(c.videoCountText);
        add({ t: 'c', id: c.channelId, title: text(c.title), handle: sub.startsWith('@') ? sub : '', subs: sub.startsWith('@') ? vids : sub, avatar: imgSrc(c.thumbnail), desc: text(c.descriptionSnippet) });
        return;
      }
    }
    const post = (n.backstagePostThreadRenderer && n.backstagePostThreadRenderer.post && n.backstagePostThreadRenderer.post.backstagePostRenderer) || n.backstagePostRenderer;
    if (post && post.postId) {
      add({ t: 'post', id: post.postId, text: text(post.contentText), when: text(post.publishedTimeText), likes: text(post.voteCount) || '', image: imgSrc(dig(post, ['backstageAttachment', 'backstageImageRenderer', 'image'])) });
      return;
    }
    if (n.continuationItemRenderer) { const t = contToken(n.continuationItemRenderer); if (t) next = t; return; }
    const chip = n.chipCloudChipRenderer, cvm = n.chipViewModel;
    if (chip || cvm) {
      const label = chip ? (text(chip.text) || '') : (cvm.text || '');
      const tok = chip ? contToken(chip.navigationEndpoint) : contToken(cvm.tapCommand);
      if (label && tok) sorts.push({ label, token: tok, on: !!(chip ? chip.isSelected : cvm.selected) });
      return;
    }
    for (const k in n) walk(n[k]);
  };
  walk(d);
  return { items, next, sorts };
}

const TAB_KEYS = { home: 'home', videos: 'videos', shorts: 'shorts', live: 'live', streams: 'live', playlists: 'playlists', community: 'posts', posts: 'posts' };
const TAB_FALLBACK = { videos: 'EgZ2aWRlb3PyBgQKAjoA', shorts: 'EgZzaG9ydHPyBgUKA5oBAA%3D%3D', live: 'EgdzdHJlYW1z8gYECgJ6AA%3D%3D', playlists: 'EglwbGF5bGlzdHMgAQ%3D%3D', posts: 'Egljb21tdW5pdHnyBgQKAkoA' };
const SEARCH_TAB = 'EgZzZWFyY2jyBgQKAloA';

function parseTabs(d) {
  const arr = dig(d, ['contents', 'twoColumnBrowseResultsRenderer', 'tabs']) || [];
  const list = []; let search = '';
  for (const t of arr) {
    const tr = t.tabRenderer || t.expandableTabRenderer; if (!tr) continue;
    const params = dig(tr, ['endpoint', 'browseEndpoint', 'params']) || '';
    const title = tr.title || '';
    if (t.expandableTabRenderer || /^search$/i.test(title)) { if (params) search = params; continue; }
    const key = TAB_KEYS[title.trim().toLowerCase()];
    if (key && !list.some((x) => x.key === key)) list.push({ key, title, params });
  }
  return { list, search };
}

function parseHeader(d, id) {
  const md = (d.metadata && d.metadata.channelMetadataRenderer) || {};
  const mf = (d.microformat && d.microformat.microformatDataRenderer) || {};
  const o = { id: md.externalId || id, title: md.title || mf.title || '', desc: md.description || mf.description || '', avatar: imgSrc(md.avatar) || imgSrc(mf.thumbnail),
    banner: '', handle: '', subs: '', videos: '', vanity: md.vanityChannelUrl || '' };
  const c4 = dig(d, ['header', 'c4TabbedHeaderRenderer']);
  if (c4) { o.title = o.title || c4.title || ''; o.banner = imgSrc(c4.banner); o.subs = text(c4.subscriberCountText); o.handle = text(c4.channelHandleText); o.videos = text(c4.videosCountText); o.avatar = o.avatar || imgSrc(c4.avatar); }
  const vm = dig(d, ['header', 'pageHeaderRenderer', 'content', 'pageHeaderViewModel']);
  if (vm) {
    o.title = o.title || dig(d, ['header', 'pageHeaderRenderer', 'pageTitle']) || dig(vm, ['title', 'dynamicTextViewModel', 'text', 'content']) || '';
    o.banner = o.banner || firstSources(vm.banner);
    o.avatar = o.avatar || firstSources(vm.image);
    o.desc = o.desc || dig(vm, ['description', 'descriptionPreviewViewModel', 'description', 'content']) || '';
    for (const t of partsOf({ metadata: vm.metadata })) {
      if (t.startsWith('@')) o.handle = o.handle || t;
      else if (/subscriber/i.test(t)) o.subs = o.subs || t;
      else if (/\bvideos?\b/i.test(t)) o.videos = o.videos || t;
    }
  }
  if (!o.handle && /^\/@/.test(o.vanity)) o.handle = o.vanity.replace(/^\//, '');
  if (!o.handle && /youtube\.com\/@/.test(o.vanity)) o.handle = '@' + o.vanity.split('/@')[1];
  return o;
}

async function resolveChannel(h) {
  h = String(h || '').trim();
  if (UC.test(h)) return h;
  if (!h) throw new Error('missing channel');
  const url = /^https?:\/\//i.test(h) ? h : 'https://www.youtube.com/' + (/^(@|channel\/|c\/|user\/)/.test(h) ? h : '@' + h);
  const d = await innertube('navigation/resolve_url', { url }, WEB);
  const id = ucIn(d.endpoint) || ucIn(d);
  if (!id) throw new Error('channel not found');
  return id;
}

// /api/channel?id=UC..|h=@handle  &tab=home|videos|shorts|live|playlists|posts|search  [&p=tabParams] [&sp=searchParams] [&q=term] [&c=continuation]
async function channelApi(q) {
  const id = await resolveChannel(q.get('id') || q.get('h'));
  const tab = q.get('tab') || 'videos', c = q.get('c') || '', term = q.get('q') || '';
  let p = q.get('p') || '', sp = q.get('sp') || '';
  if (c) { const r = parseItems(await innertube('browse', { continuation: c }, WEB)); return { id, tab, items: r.items, next: r.next, sorts: r.sorts }; }
  const out = { id, tab };
  if (!p && tab !== 'home' && !(tab === 'search' && sp)) {          // first call: also fetch header + tab list
    const d0 = await innertube('browse', { browseId: id }, WEB);
    const tabs = parseTabs(d0);
    out.channel = parseHeader(d0, id); out.tabs = tabs.list; out.sp = tabs.search || SEARCH_TAB; sp = out.sp;
    p = (tabs.list.find((t) => t.key === tab) || {}).params || TAB_FALLBACK[tab] || '';
  } else if (tab === 'home') {
    const d0 = await innertube('browse', { browseId: id }, WEB);
    const tabs = parseTabs(d0), r = parseItems(d0);
    return { id, tab, channel: parseHeader(d0, id), tabs: tabs.list, sp: tabs.search || SEARCH_TAB, items: r.items.slice(0, 60), next: '', sorts: [] };
  }
  const body = tab === 'search' ? { browseId: id, params: sp || SEARCH_TAB, query: term } : { browseId: id, params: p };
  if (tab !== 'search' && !p) throw new Error('this channel has no ' + tab + ' tab');
  const r = parseItems(await innertube('browse', body, WEB));
  out.items = r.items; out.next = r.next; out.sorts = r.sorts;
  return out;
}

// /api/playlist?id=PL..  [&c=continuation]
async function playlistApi(q) {
  const id = q.get('id') || '', c = q.get('c') || '';
  if (!/^[\w-]{10,64}$/.test(id) && !c) throw new Error('bad playlist id');
  if (c) { const r = parseItems(await innertube('browse', { continuation: c }, WEB)); return { id, items: r.items.filter((i) => i.t === 'v'), next: r.next }; }
  const d = await innertube('browse', { browseId: 'VL' + id }, WEB);
  const r = parseItems(d);
  const title = text(dig(d, ['header', 'playlistHeaderRenderer', 'title'])) || dig(d, ['header', 'pageHeaderRenderer', 'pageTitle']) ||
    text(dig(d, ['sidebar', 'playlistSidebarRenderer', 'items', 0, 'playlistSidebarPrimaryInfoRenderer', 'title'])) || (dig(d, ['metadata', 'playlistMetadataRenderer', 'title']) || '');
  return { id, title, items: r.items.filter((i) => i.t === 'v'), next: r.next };
}

const CLIENTS = [
  [MWEB, MWEB_UA],
  [{ clientName: 'ANDROID_VR', clientVersion: '1.60.19', deviceMake: 'Oculus', deviceModel: 'Quest 3', androidSdkVersion: 32, osName: 'Android', osVersion: '12L', hl: 'en', gl: 'US' },
   'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip'],
  [ANDROID, ANDROID_UA],
  [{ clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82', hl: 'en', gl: 'US' },
   'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)'],
  [{ clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER', clientVersion: '2.0', hl: 'en', gl: 'US' },
   'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version'],
  [{ clientName: 'WEB_EMBEDDED_PLAYER', clientVersion: '1.20260901.00.00', hl: 'en', gl: 'US' },
   'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'],
  [{ clientName: 'TVHTML5', clientVersion: '7.20260901.08.00', hl: 'en', gl: 'US' },
   'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version'],
];


// Start tasks one after another (next one starts after `gap` ms, or immediately when the previous one fails);
// resolve with the first success, reject with all error messages once every task has failed.
function staggered(tasks, gap) {
  return new Promise((resolve, reject) => {
    const n = tasks.length, errs = []; let next = 0, finished = 0, won = false, timer = null;
    const launch = () => {
      if (won || next >= n) return;
      clearTimeout(timer);
      const i = next++;
      if (next < n) timer = setTimeout(launch, gap);
      Promise.resolve().then(tasks[i]).then((v) => { if (!won) { won = true; clearTimeout(timer); resolve(v); } },
        (e) => { errs.push(String((e && e.message) || e)); if (++finished === n && !won) reject(new Error(errs.join(' | '))); else launch(); });
    };
    launch();
  });
}

// Short-lived per-isolate cache of extraction results (also de-duplicates simultaneous requests for one video).
const SCACHE = new Map(), SFLIGHT = new Map(), STTL = 4 * 60 * 1000;
const cloneS = (s) => ({ ...s, video: (s.video || []).map((v) => ({ ...v })) });
async function streamsCached(id, fresh) {
  if (fresh) { SCACHE.delete(id); SFLIGHT.delete(id); }
  const hit = SCACHE.get(id);
  if (hit && Date.now() - hit.t < STTL) return cloneS(hit.s);
  let p = SFLIGHT.get(id);
  if (!p) {
    p = streams(id, '').then((s) => { SCACHE.set(id, { t: Date.now(), s }); if (SCACHE.size > 60) SCACHE.delete(SCACHE.keys().next().value); return s; })
      .finally(() => SFLIGHT.delete(id));
    SFLIGHT.set(id, p);
  }
  return cloneS(await p);
}

async function streams(id, poToken = '') {
  if (!/^[\w-]{11}$/.test(id || '')) throw new Error('bad id');
  const errs = [];

  // Preferred route: MWEB player metadata + video-bound GVS PO token.
  // The PO token is NOT sent as serviceIntegrityDimensions on the player call;
  // it is attached to each Google Video Server URL returned by the player.
  if (poToken) {
    try {
      const d = await innertube('player', {
        videoId: id,
        contentCheckOk: true,
        racyCheckOk: true
      }, MWEB, MWEB_UA);

      const ps = d.playabilityStatus || {};
      if (ps.status && ps.status !== 'OK') throw new Error(ps.reason || ps.status);

      const sd = d.streamingData || {};
      const vd = d.videoDetails || {};
      const addPot = (raw) => {
        try {
          const u = new URL(raw);
          if (u.hostname.endsWith('.googlevideo.com')) {
            u.searchParams.set('pot', poToken);
          }
          return u.toString();
        } catch { return raw; }
      };

      // Native <video> needs a muxed stream (video + audio). Do not offer
      // adaptive video-only formats as if they were independently playable.
      const muxed = (sd.formats || [])
        .filter(f => f.url && (f.mimeType || '').startsWith('video/'))
        .map(f => ({
          url: addPot(f.url),
          h: f.height || 0,
          mimeType: f.mimeType || '',
          hasVideo: true
        }))
        .filter(f => f.h > 0);

      const adaptive = sd.adaptiveFormats || [];
      const audioFormats = adaptive
        .filter(f => f.url && (f.mimeType || '').startsWith('audio/'))
        .sort((a, b) =>
          ((b.mimeType.includes('mp4') ? 1 : 0) - (a.mimeType.includes('mp4') ? 1 : 0)) ||
          ((b.bitrate || 0) - (a.bitrate || 0))
        );
      const audio = audioFormats[0] ? addPot(audioFormats[0].url) :
        (muxed[0] ? muxed[0].url : '');

      if (!muxed.length && !audio) {
        const sabr = !!sd.serverAbrStreamingUrl;
        throw new Error(sabr
          ? 'MWEB returned SABR streaming only; no direct muxed format is available'
          : 'MWEB returned no direct playable formats');
      }

      return {
        title: vd.title,
        author: vd.author,
        cid: vd.channelId || '',
        dur: +vd.lengthSeconds || 0,
        video: muxed,
        audio,
        userAgent: MWEB_UA,
        extractionClient: 'MWEB_GVS_PO',
        formatDiagnostics: {
          muxedVideo: muxed.length,
          adaptiveAudio: audioFormats.length,
          adaptiveVideoOnly: adaptive.filter(f =>
            f.url && (f.mimeType || '').startsWith('video/')
          ).length,
          sabrOnly: !muxed.length && !!sd.serverAbrStreamingUrl
        }
      };
    } catch (e) {
      errs.push('MWEB_GVS_PO: ' + ((e && e.message) || e));
    }
  }

  // Retain the prior clients as fallback diagnostics; do not silently claim
  // that their returned media URLs are guaranteed to work.
  const ORDER = [...CLIENTS.filter(([c]) => c.clientName !== 'MWEB'), ...CLIENTS.filter(([c]) => c.clientName === 'MWEB')];
  const one = async ([client, ua]) => {
    try {
      const d = await innertube('player', { videoId: id, contentCheckOk: true, racyCheckOk: true }, client, ua, 1);
      const ps = d.playabilityStatus || {};
      if (ps.status && ps.status !== 'OK') throw new Error(ps.reason || ps.status);
      const sd = d.streamingData || {};
      const vd = d.videoDetails || {};
      const muxed = (sd.formats || [])
        .filter(f => f.url && (f.mimeType || '').startsWith('video/'))
        .map(f => ({ url: f.url, h: f.height || 0, mimeType: f.mimeType || '', hasVideo: true }));
      const aud = (sd.adaptiveFormats || [])
        .filter(f => f.url && (f.mimeType || '').startsWith('audio/'))
        .sort((x, y) =>
          ((y.mimeType.includes('mp4') ? 1 : 0) - (x.mimeType.includes('mp4') ? 1 : 0)) ||
          ((y.bitrate || 0) - (x.bitrate || 0))
        );
      if (!muxed.length && !aud.length) throw new Error('no direct streams');
      return {
        title: vd.title,
        author: vd.author,
        cid: vd.channelId || '',
        dur: +vd.lengthSeconds || 0,
        video: muxed,
        audio: aud[0] && aud[0].url,
        userAgent: ua,
        extractionClient: client.clientName
      };
    } catch (e) {
      throw new Error(client.clientName + ': ' + ((e && e.message) || e));
    }
  };
  // Clients are tried in parallel with a short stagger: the first good answer wins, so one slow or blocked client
  // no longer holds up the others (before, 7 clients were tried one after another and could run past the page's timeout).
  try { return await staggered(ORDER.map((c) => () => one(c)), 900); }
  catch (e) { errs.push(String((e && e.message) || e)); }
  const all = errs.join(' | ');
  throw new Error((/confirm you.re not a bot|LOGIN_REQUIRED|Sign in/i.test(all) ? 'YouTube is bot-checking this Cloudflare location (retry, or use the public servers). ' : '') + all);
}



// Public Piped / Invidious servers, queried from the Worker (no browser CORS limits).
// Their media URLs are meant for browsers, so they are returned as-is, not wrapped by /api/proxy.
const PUB_PIPED = ['https://pipedapi.kavin.rocks', 'https://pipedapi-libre.kavin.rocks', 'https://pipedapi.adminforge.de', 'https://api.piped.private.coffee', 'https://pipedapi.drgns.space', 'https://pipedapi.ducks.party', 'https://piped-api.codespace.cz', 'https://pipedapi.reallyaweso.me'];
const PUB_INV = ['https://inv.nadeko.net', 'https://invidious.nerdvpn.de', 'https://yt.chocolatemoo53.com', 'https://invidious.tiekoetter.com'];
const INSTANCE_TTL = 15 * 60 * 1000;
let INSTANCE_CACHE = null;
let INSTANCE_FLIGHT = null;
const cleanInstanceUrl = (raw) => {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol !== 'https:' || u.username || u.password || u.port && u.port !== '443') return '';
    if (/\.(onion|i2p|ygg|local|internal)$/i.test(u.hostname) || /^(localhost|127\.|10\.|192\.168\.|169\.254\.)/i.test(u.hostname) || /^\[.*\]$/.test(u.hostname)) return '';
    return u.origin.replace(/\/$/, '');
  } catch { return ''; }
};
async function discoverPublicInstances(force = false) {
  if (!force && INSTANCE_CACHE && Date.now() - INSTANCE_CACHE.t < INSTANCE_TTL) return INSTANCE_CACHE.data;
  if (INSTANCE_FLIGHT) return INSTANCE_FLIGHT;
  INSTANCE_FLIGHT = (async () => {
    const sourceErrors = [];
    const fetchText = async (url, accept = 'text/plain, application/json') => {
      const r = await fetch(url, { headers: { 'user-agent': 'PTTube-instance-discovery/1.0 (+public instance lookup)', accept }, signal: AbortSignal.timeout(9000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    };
    const fetchJson = async (url) => JSON.parse(await fetchText(url, 'application/json'));

    // Official/community-maintained directories.
    let piped = [];
    try {
      const md = await fetchText('https://raw.githubusercontent.com/TeamPiped/documentation/main/content/docs/public-instances/index.md');
      piped = md.split(/\r?\n/).map((line) => {
        if (!line.includes('|')) return '';
        const cells = line.split('|').map((x) => x.trim());
        return cleanInstanceUrl(cells.find((x) => /^https:\/\//i.test(x)) || '');
      }).filter(Boolean);
    } catch (e) { sourceErrors.push('Piped directory: ' + String(e.message || e).slice(0, 100)); }

    let inv = [];
    try {
      const rows = await fetchJson('https://api.invidious.io/instances.json?sort_by=health');
      inv = (Array.isArray(rows) ? rows : []).map((row) => {
        const info = Array.isArray(row) ? row[1] : null;
        if (!info || (info.type && info.type !== 'https')) return '';
        return cleanInstanceUrl(info.uri || '');
      }).filter(Boolean);
    } catch (e) { sourceErrors.push('Invidious directory: ' + String(e.message || e).slice(0, 100)); }

    // Community/forum discovery. Search only public, read-only endpoints on Reddit and Lemmy;
    // never follow links supplied by posts. Only URLs extracted from relevant posts are candidates.
    const forumPiped = [], forumInv = [];
    const forumSources = [
      { name: 'Reddit Piped', kind: 'piped', url: 'https://www.reddit.com/search.json?q=pipedapi&type=link&sort=new&limit=50' },
      { name: 'Reddit Invidious', kind: 'inv', url: 'https://www.reddit.com/search.json?q=invidious%20instance&type=link&sort=new&limit=50' },
      { name: 'Lemmy Piped', kind: 'piped', url: 'https://lemmy.world/api/v3/search?q=pipedapi&type_=Posts&sort=New&limit=50' },
      { name: 'Lemmy Invidious', kind: 'inv', url: 'https://lemmy.world/api/v3/search?q=invidious%20instance&type_=Posts&sort=New&limit=50' }
    ];
    const blockedForumHosts = /(^|\.)(reddit\.com|redd\.it|lemmy\.world|github\.com|githubusercontent\.com|youtube\.com|youtu\.be|google\.com|wikipedia\.org|archive\.org)$/i;
    const postStrings = (root) => {
      const out = [], seen = new Set();
      const walk = (v, depth = 0, key = '') => {
        if (depth > 8 || v == null) return;
        if (typeof v === 'string') {
          if (/^(title|selftext|body|url|link|description|content|name|permalink)$/i.test(key) && v.length < 20000 && !seen.has(v)) { seen.add(v); out.push(v); }
          return;
        }
        if (Array.isArray(v)) { for (const x of v.slice(0, 150)) walk(x, depth + 1, key); return; }
        if (typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, depth + 1, k);
      };
      walk(root); return out.join('\n');
    };
    const extractForumUrls = (text) => [...text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)]
      .map((m) => m[0].replace(/[)\]},.;!?]+$/g, ''))
      .filter(Boolean);
    await Promise.all(forumSources.map(async (src) => {
      try {
        const data = await fetchJson(src.url);
        const text = postStrings(data);
        const relevant = src.kind === 'piped' ? /\bpiped\b/i.test(text) : /invidious/i.test(text);
        if (!relevant) return;
        for (const raw of extractForumUrls(text)) {
          let host = '';
          try { host = new URL(raw).hostname.toLowerCase(); } catch { continue; }
          if (blockedForumHosts.test(host)) continue;
          const looksLikeType = src.kind === 'piped'
            ? /piped/i.test(host)
            : /(^|\.)invidious\./i.test(host) || /(^|\.)(inv|iv)\./i.test(host) || /(^|\.)yewtu\.be$/i.test(host) || /(^|\.)yt\./i.test(host);
          if (!looksLikeType) continue;
          const base = cleanInstanceUrl(raw);
          if (base) (src.kind === 'piped' ? forumPiped : forumInv).push(base);
        }
      } catch (e) { sourceErrors.push(src.name + ': ' + String(e.message || e).slice(0, 100)); }
    }));

    const unique = (a) => [...new Set(a)].slice(0, 50);
    const allPiped = unique([...PUB_PIPED, ...piped, ...forumPiped]);
    const allInv = unique([...PUB_INV, ...inv, ...forumInv]);
    const testPool = async (urls, kind) => {
      const checks = await Promise.all(urls.map(async (base) => {
        try {
          const path = kind === 'piped' ? '/healthcheck' : '/api/v1/stats';
          const r = await fetch(base + path, { headers: { 'user-agent': 'PTTube-instance-discovery/1.0', accept: 'application/json, text/plain' }, signal: AbortSignal.timeout(6500) });
          if (!r.ok) return null;
          if (kind === 'inv') {
            const d = await r.json();
            if (!d || !(d.version || d.software)) return null;
          }
          return base;
        } catch { return null; }
      }));
      return checks.filter(Boolean);
    };
    const [goodPiped, goodInv] = await Promise.all([
      testPool(allPiped, 'piped'),
      testPool(allInv, 'inv')
    ]);
    const goodPipedSet = new Set(goodPiped), goodInvSet = new Set(goodInv);
    const data = {
      piped: unique(goodPiped), inv: unique(goodInv),
      discovered: { piped: piped.length, inv: inv.length, forumPiped: unique(forumPiped).length, forumInv: unique(forumInv).length },
      checked: { piped: goodPiped.length, inv: goodInv.length, forumPiped: unique(forumPiped).filter((x) => goodPipedSet.has(x)).length, forumInv: unique(forumInv).filter((x) => goodInvSet.has(x)).length },
      sourceErrors, checkedAt: new Date().toISOString()
    };
    // Keep a usable fallback pool if all discovered/known candidates fail their API checks.
    if (!data.piped.length) data.piped = PUB_PIPED.slice();
    if (!data.inv.length) data.inv = PUB_INV.slice();
    INSTANCE_CACHE = { t: Date.now(), data };
    return data;
  })().finally(() => { INSTANCE_FLIGHT = null; });
  return INSTANCE_FLIGHT;
}
async function pubStreams(id) {
  if (!/^[\w-]{11}$/.test(id || '')) throw new Error('bad id');
  const get = async (url) => {
    const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(new URL(url).host + ' ' + r.status);
    return r.json();
  };
  const pool = await discoverPublicInstances();
  const jobs = [
    ...pool.piped.map((b) => async () => {
      const d = await get(`${b}/streams/${id}`);
      const v = (d.videoStreams || []).filter((s) => !s.videoOnly && s.url).map((s) => ({ url: s.url, h: parseInt(s.quality) || 0 }));
      const a = (d.audioStreams || []).filter((s) => s.url).sort((x, y) => y.bitrate - x.bitrate);
      const am = a.find((s) => /mp4|m4a/.test(s.mimeType || '')) || a[0];
      if (!v.length && !am) throw new Error('empty');
      return { title: d.title, author: d.uploader, cid: (String(d.uploaderUrl || '').match(/(UC[\w-]{22})/) || [])[1] || '', dur: d.duration, video: v, audio: am && am.url, extractionClient: 'Public Piped via Worker' };
    }),
    ...pool.inv.map((b) => async () => {
      const d = await get(`${b}/api/v1/videos/${id}?local=true`);
      const v = (d.formatStreams || []).map((s) => ({ url: s.url, h: parseInt(s.qualityLabel) || 0 }));
      const a = (d.adaptiveFormats || []).filter((s) => (s.type || '').startsWith('audio')).sort((x, y) => y.bitrate - x.bitrate);
      if (!v.length && !a.length) throw new Error('empty');
      return { title: d.title, author: d.author, cid: d.authorId || '', dur: d.lengthSeconds, video: v, audio: a[0] && a[0].url, extractionClient: 'Public Invidious via Worker' };
    }),
  ];
  try { return await Promise.any(jobs.map((j) => j())); }
  catch (e) { throw new Error('no public server answered: ' + (e.errors || []).slice(0, 3).map((x) => x.message).join('; ')); }
}


// Diagnostics: which Cloudflare data center served this request, what each YouTube client answered,
// whether a returned media URL is fetchable, and which public servers are up. Open /api/diag?k=TOKEN
async function diag(req, id, env = {}) {
  const cf = req.cf || {};
  const out = { time: new Date().toISOString(), colo: cf.colo || '?', country: cf.country || '?', placement: req.headers.get('cf-placement') || null, video: id, clients: [], media: null, public: [] };
  if (!/^[\w-]{11}$/.test(id || '')) throw new Error('bad id');
  let sample = null;
  for (const [client, ua] of CLIENTS) {
    const t0 = Date.now();
    try {
      const d = await innertube('player', { videoId: id, contentCheckOk: true, racyCheckOk: true }, client, ua);
      const ps = d.playabilityStatus || {}, sd = d.streamingData || {};
      const f = (sd.formats || []).concat(sd.adaptiveFormats || []);
      const direct = f.filter((x) => x.url);
      out.clients.push({ client: client.clientName, status: ps.status || '?', reason: ps.reason || '', formats: f.length, directUrls: direct.length, sabrOnly: !!sd.serverAbrStreamingUrl && !direct.length, ms: Date.now() - t0 });
      if (!sample && direct.length) sample = { url: direct[0].url, ua, client: client.clientName };
    } catch (e) { out.clients.push({ client: client.clientName, error: String((e && e.message) || e).slice(0, 120), ms: Date.now() - t0 }); }
  }
  if (sample) {
    const t0 = Date.now();
    try {
      const r = await fetch(sample.url, { headers: { 'user-agent': sample.ua, range: 'bytes=0-1' } });
      out.media = { client: sample.client, status: r.status, ms: Date.now() - t0, urlParams: [...new URL(sample.url).searchParams.keys()].filter((k) => ['ip', 'pot', 'c', 'expire', 'sig', 'n'].includes(k)) };
    } catch (e) { out.media = { client: sample.client, error: String((e && e.message) || e).slice(0, 120) }; }
  }
  const pool = await discoverPublicInstances();
  const probes = [...pool.piped.map((b) => ['piped', b, `${b}/streams/${id}`]), ...pool.inv.map((b) => ['invidious', b, `${b}/api/v1/videos/${id}?local=true`])];
  out.public = await Promise.all(probes.map(async ([kind, b, url]) => {
    const t0 = Date.now();
    try { const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) }); return { kind, host: new URL(b).host, status: r.status, ms: Date.now() - t0 }; }
    catch (e) { return { kind, host: new URL(b).host, error: String((e && e.message) || e).slice(0, 80), ms: Date.now() - t0 }; }
  }));

  // Explicitly inspect each configured regional Worker. The regional /api/diag call
  // reports that Worker's own colo/client results; /api/streams separately verifies
  // that it can return usable formats. This does not recurse because regional Workers
  // are deployed as extractors, not coordinators.
  const regionalBases = [env.REGION_WORKER_1, env.REGION_WORKER_2].filter(Boolean);
  out.regions = await Promise.all(regionalBases.map(async (base, index) => {
    const started = Date.now();
    let root;
    try {
      root = new URL(base);
      if (root.protocol !== 'https:' || root.username || root.password) throw new Error('regional worker URL must be HTTPS');
      const auth = env.TOKEN ? '&k=' + encodeURIComponent(env.TOKEN) : '';
      const diagUrl = new URL('/api/diag?id=' + encodeURIComponent(id) + auth, root);
      const diagRes = await fetch(diagUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(25000) });
      let regionalDiagnostic = null;
      if (diagRes.ok) regionalDiagnostic = await diagRes.json();
      else throw new Error('regional diagnostic HTTP ' + diagRes.status);

      const streamUrl = new URL('/api/streams?id=' + encodeURIComponent(id) + '&fresh=1' + auth, root);
      const streamRes = await fetch(streamUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(25000) });
      const streamBody = await streamRes.json().catch(() => ({}));
      if (!streamRes.ok) throw new Error('regional streams HTTP ' + streamRes.status + ': ' + (streamBody.error || 'unknown error'));
      const video = Array.isArray(streamBody.video) ? streamBody.video : [];
      const audio = !!streamBody.audio;
      let media = null;
      const candidate = video.find(v => v && v.url);
      if (candidate) {
        try {
          const mediaUrl = new URL(candidate.url, root);
          const mr = await fetch(mediaUrl, { headers: { range: 'bytes=0-1' }, signal: AbortSignal.timeout(12000) });
          media = { status: mr.status, ok: mr.ok || mr.status === 206, contentType: mr.headers.get('content-type') || 'unknown' };
          try { await mr.body?.cancel(); } catch {}
        } catch (e) { media = { error: String((e && e.message) || e).slice(0, 160), ok: false }; }
      }
      return {
        name: index === 0 ? 'east' : 'europe', worker: root.origin,
        // `colo` is the ingress colo; `cf-placement` identifies the actual
        // Smart Placement execution location when Cloudflare supplies it.
        colo: regionalDiagnostic.colo || diagRes.headers.get('x-pt-colo') || '?',
        placement: diagRes.headers.get('cf-placement') || regionalDiagnostic.placement || diagRes.headers.get('x-pt-placement') || null,
        diagnostic: { clients: regionalDiagnostic.clients || [], media: regionalDiagnostic.media || null },
        extraction: { status: 'ok', videoFormats: video.length, audioAvailable: audio, extractionClient: streamBody.extractionClient || null },
        media, elapsedMs: Date.now() - started
      };
    } catch (e) {
      return { name: index === 0 ? 'east' : 'europe', worker: root ? root.origin : String(base), status: 'error', error: String((e && e.message) || e).slice(0, 240), elapsedMs: Date.now() - started };
    }
  }));
  out.regionalWorkersConfigured = regionalBases.length;
  return out;
}

// Browser-side BotGuard bridge. The browser executes the attestation VM;
// this Worker relays only narrowly allow-listed challenge/GenerateIT calls.
const BG_ALLOWED = (raw) => {
  try {
    const u = new URL(raw);
    if (u.hostname === 'jnn-pa.googleapis.com') {
      return u.pathname === '/$rpc/google.internal.waa.v1.Waa/Create' ||
             u.pathname === '/$rpc/google.internal.waa.v1.Waa/GenerateIT';
    }
    if (u.hostname === 'www.youtube.com') {
      return u.pathname.startsWith('/youtubei/v1/att/') ||
             u.pathname.startsWith('/s/player/');
    }
    return false;
  } catch { return false; }
};

async function bgProxy(req) {
  let p;
  try { p = await req.json(); } catch { return json(400, { error: 'invalid proxy request' }); }
  if (!p || typeof p.url !== 'string' || !BG_ALLOWED(p.url)) {
    return json(400, { error: 'BotGuard proxy destination is not allowed' });
  }
  const method = p.method === 'GET' ? 'GET' : 'POST';
  const headers = new Headers();
  if (p.headers && typeof p.headers === 'object') {
    for (const [k, v] of Object.entries(p.headers)) {
      if (/^(content-type|accept|x-goog-api-key|x-user-agent|user-agent)$/i.test(k) &&
          typeof v === 'string' && v.length < 1000) headers.set(k, v);
    }
  }
  const target = new URL(p.url);
  if (target.hostname === 'jnn-pa.googleapis.com') {
    if (!headers.has('origin')) headers.set('origin', 'https://www.youtube.com');
    if (!headers.has('referer')) headers.set('referer', 'https://www.youtube.com/');
  }
  const init = { method, headers, redirect: 'manual' };
  if (method !== 'GET' && typeof p.body === 'string') init.body = p.body;
  try {
    const upstream = await fetch(p.url, init);
    // Do not follow redirects: each destination would require a fresh allowlist decision.
    const body = await upstream.text();
    return json(200, {
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') || 'text/plain; charset=utf-8' },
      body
    });
  } catch (e) {
    return json(502, { error: 'BotGuard upstream request failed: ' + String(e && e.message || e) });
  }
}

const allowedHost = (raw) => { try { const u = new URL(raw); return u.protocol === 'https:' && (u.hostname === 'googlevideo.com' || u.hostname.endsWith('.googlevideo.com')); } catch { return false; } };
const safeName = (s) => (s || 'video').replace(/[\\/:*?"<>|]+/g, '').slice(0, 120).trim() || 'video';

async function media(req, url, userAgent = ANDROID_UA, extra = {}) {
  // Only User-Agents from the extraction client allow-list may reach Google Video.
  const knownClientUA = CLIENTS.some(([, knownUA]) => knownUA === userAgent);
  const browserWebUA = typeof userAgent === 'string' && userAgent.length >= 20 &&
    userAgent.length <= 512 && /^Mozilla\/5\.0 /.test(userAgent);
  if (!knownClientUA && !browserWebUA) {
    return json(400, { error: 'unknown extraction client' });
  }
  const h = { 'user-agent': userAgent };
  const range = req.headers.get('range');
  const ifRange = req.headers.get('if-range');
  if (range) h.range = range;
  if (ifRange) h['if-range'] = ifRange;

  if (!allowedHost(url)) return json(400, { error: 'host not allowed' });
  // Follow a small number of redirects, validating every destination.
  let target = url, up;
  for (let i = 0; i <= 4; i++) {
    up = await fetch(target, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers: h, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(up.status)) break;
    const location = up.headers.get('location');
    if (!location || i === 4) return json(502, { error: 'media redirect limit or missing location' });
    const next = new URL(location, target).toString();
    if (!allowedHost(next)) return json(502, { error: 'media redirect destination rejected' });
    target = next;
  }
  const out = new Headers(extra);
  for (const k of [
    'content-type', 'content-length', 'content-range', 'accept-ranges',
    'etag', 'last-modified', 'cache-control'
  ]) {
    if (up.headers.get(k)) out.set(k, up.headers.get(k));
  }
  out.set('x-pt-upstream-status', String(up.status));
  out.set('x-pt-upstream-content-type', up.headers.get('content-type') || 'unknown');
  const body = req.method === 'HEAD' || up.status === 204 || up.status === 304 ? null : up.body;
  return new Response(body, { status: up.status, headers: out });
}

const json = (code, obj) => new Response(JSON.stringify(obj), { status: code, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,HEAD,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,range,if-range',
  'access-control-expose-headers': 'content-length,content-range,accept-ranges,etag,last-modified,x-pt-upstream-status,x-pt-upstream-content-type,x-pt-colo,x-pt-refreshed'
};

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const r = await handle(req, env);
    if (new URL(req.url).pathname.startsWith('/api/')) { const h = new Headers(r.headers); for (const k in CORS) h.set(k, CORS[k]); h.set('x-pt-colo', (req.cf && req.cf.colo) || '?'); h.set('x-pt-placement', req.headers.get('cf-placement') || '?'); return new Response(r.body, { status: r.status, headers: h }); }
    return r;
  },
};


async function tryRegionalExtractor(base, id, token, pot) {
  try {
    const root = new URL(base);
    if (root.protocol !== 'https:' || root.username || root.password) throw new Error('regional worker URL must be HTTPS');
    const q = new URLSearchParams({ id, fresh: '1' });
    if (pot) q.set('pot', pot);
    if (token) q.set('k', token);
    const started = Date.now();
    const res = await fetch(new URL('/api/streams?' + q.toString(), root), { signal: AbortSignal.timeout(18000), headers: { accept: 'application/json' } });
    const colo = res.headers.get('x-pt-colo') || '?';
    if (!res.ok) throw new Error('HTTP ' + res.status + ' from colo ' + colo);
    const data = await res.json();
    if (!data || !Array.isArray(data.video) || (!data.video.length && !data.audio)) throw new Error('regional worker returned no usable streams');
    // Regional proxy URLs must stay on the same Worker/egress that created the signed YouTube URLs.
    for (const v of data.video) if (v.url && v.url.startsWith('/')) v.url = new URL(v.url, root).toString();
    if (data.audio && data.audio.startsWith('/')) data.audio = new URL(data.audio, root).toString();
    data.extractionClient = (data.extractionClient || 'unknown') + ' via regional colo ' + colo;
    data.regionDiagnostics = { worker: root.origin, colo, elapsedMs: Date.now() - started, videoFormats: data.video.length, audioAvailable: !!data.audio };
    return data;
  } catch (e) { return { _regionalError: String((e && e.message) || e) }; }
}

const handleObj = {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/api/')) return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
    if (env.TOKEN && u.searchParams.get('k') !== env.TOKEN) return json(401, { error: 'bad or missing access token' });
    try {
      if (u.pathname === '/api/ping') return json(200, { ok: true });
      if (u.pathname === '/api/region-info') return json(200, { ok: true, role: 'coordinator', colo: (req.cf && req.cf.colo) || '?', country: (req.cf && req.cf.country) || '?', placement: req.headers.get('cf-placement') || null, regionalWorkersConfigured: [env.REGION_WORKER_1, env.REGION_WORKER_2].filter(Boolean).length });
      if (u.pathname === '/api/bg-proxy') return await bgProxy(req);
      if (u.pathname === '/api/search') return json(200, await search(u.searchParams.get('q') || '', u.searchParams.get('type') || ''));
      if (u.pathname === '/api/channel') return json(200, await channelApi(u.searchParams));
      if (u.pathname === '/api/playlist') return json(200, await playlistApi(u.searchParams));
      if (u.pathname === '/api/diag') return json(200, await diag(req, u.searchParams.get('id') || 'HwAPLk_sQ3w', env));
      if (u.pathname === '/api/pub') return json(200, await pubStreams(u.searchParams.get('id')));
      if (u.pathname === '/api/instances') return json(200, await discoverPublicInstances(u.searchParams.get('refresh') === '1'));
      if (u.pathname === '/api/comments') return json(200, await comments(u.searchParams.get('id'), u.searchParams.get('c') || ''));
      if (u.pathname === '/api/related') return json(200, await related(u.searchParams.get('id')));
      if (u.pathname === '/api/streams') {
        let streamArgs = {
          id: u.searchParams.get('id'),
          pot: u.searchParams.get('pot') || '',
          ua: u.searchParams.get('ua') || ''
        };
        if (req.method === 'POST') {
          try { streamArgs = { ...streamArgs, ...(await req.json()) }; }
          catch { return json(400, { error: 'invalid stream request body' }); }
        }
        let s = null;
        const regionalAttempts = [];
        // Try the primary local colo first. If it fails or returns audio without video, ask the two independently placed Workers.
        try { s = streamArgs.pot ? await streams(streamArgs.id, streamArgs.pot) : await streamsCached(streamArgs.id, u.searchParams.get('fresh') === '1'); }
        catch (e) { regionalAttempts.push('primary: ' + String((e && e.message) || e)); }
        if (!s || !(s.video || []).length) {
          for (const base of [env.REGION_WORKER_1, env.REGION_WORKER_2].filter(Boolean)) {
            const candidate = await tryRegionalExtractor(base, streamArgs.id, env.TOKEN || '', streamArgs.pot || '');
            if (candidate._regionalError) { regionalAttempts.push(candidate._regionalError); continue; }
            if (!s || (candidate.video || []).length > (s.video || []).length || (!(s.video || []).length && !!candidate.audio && !s.audio)) s = candidate;
            if ((s.video || []).length) break;
          }
        }
        if (!s) throw new Error('All built-in extraction locations failed: ' + regionalAttempts.join(' | '));
        if (!(s.video || []).length && regionalAttempts.length) s.regionFallbackErrors = regionalAttempts;
        const k = env.TOKEN ? '&k=' + encodeURIComponent(env.TOKEN) : '';
        const ua = s.userAgent;
        const knownUA = CLIENTS.some(([, known]) => known === ua);
        if (!knownUA) throw new Error('unknown extraction client');
        // id/f/h let /api/proxy re-extract on a 403 (the signed URL is tied to the IP that extracted it).
        const wrap = (x, f, h) => '/api/proxy?u=' + encodeURIComponent(x) +
          '&ua=' + encodeURIComponent(ua) + '&id=' + encodeURIComponent(streamArgs.id) + '&f=' + f + '&h=' + (h || 0) + k;
        if (!s.regionDiagnostics) {
          s.video = s.video.map((v) => ({ ...v, url: wrap(v.url, 'v', v.h) }));
          if (s.audio) s.audio = wrap(s.audio, 'a', 0);
        }
        return json(200, s);
      }
      if (u.pathname === '/api/proxy') {
        const t = u.searchParams.get('u');
        if (!allowedHost(t)) return json(400, { error: 'host not allowed' });
        const ua = u.searchParams.get('ua') || ANDROID_UA;
        const knownUA = CLIENTS.some(([, known]) => known === ua);
        if (!knownUA) return json(400, { error: 'unknown extraction client' });
        let res = await media(req, t, ua);
        const rid = u.searchParams.get('id') || '';
        if ((res.status === 403 || res.status === 410) && /^[\w-]{11}$/.test(rid)) {
          // The signed URL was refused (usually because it is bound to a different egress IP than this request).
          // Extract again right now, in this same invocation, and fetch the fresh URL instead.
          try { if (res.body) await res.body.cancel(); } catch (e) { /* ignore */ }
          const s = await streamsCached(rid, true);
          const h = +u.searchParams.get('h') || 0;
          const nu = u.searchParams.get('f') === 'a' ? s.audio
            : ([...(s.video || [])].sort((a, b) => Math.abs(a.h - h) - Math.abs(b.h - h))[0] || {}).url;
          if (nu) { res = await media(req, nu, s.userAgent, { 'x-pt-refreshed': '1' }); }
        }
        return res;
      }
      if (u.pathname === '/api/download') {
        const type = u.searchParams.get('type') === 'mp3' ? 'mp3' : 'mp4';
        let s = u.searchParams.get('pot') ? await streams(u.searchParams.get('id'), u.searchParams.get('pot')) : await streamsCached(u.searchParams.get('id'));
        const name = encodeURIComponent(safeName(s.title));
        if (type === 'mp4') {
          const best = [...s.video].sort((a, b) => b.h - a.h)[0];
          if (!best) throw new Error('No video stream available');
          let r1 = await media(req, best.url, s.userAgent, { 'content-disposition': `attachment; filename*=UTF-8''${name}.mp4` });
          if (r1.status === 403 || r1.status === 410) {
            try { if (r1.body) await r1.body.cancel(); } catch (e) { /* ignore */ }
            s = await streamsCached(u.searchParams.get('id'), true);
            const b2 = [...s.video].sort((a, b) => b.h - a.h)[0];
            if (b2) r1 = await media(req, b2.url, s.userAgent, { 'content-disposition': `attachment; filename*=UTF-8''${name}.mp4` });
          }
          return r1;
        }
        const lo = [...s.video].sort((a, b) => (a.h || 9999) - (b.h || 9999))[0];
        if (!s.audio && !lo) throw new Error('No audio stream available');
        let res = s.audio ? await media(req, s.audio, s.userAgent, { 'content-disposition': `attachment; filename*=UTF-8''${name}.m4a` }) : null;
        // Audio-only URLs are often refused (403); the muxed stream still carries the audio.
        if ((!res || res.status >= 400) && lo) res = await media(req, lo.url, s.userAgent, { 'content-disposition': `attachment; filename*=UTF-8''${name}.m4a` });
        return res;
      }
      return json(404, { error: 'not found' });
    } catch (e) {
      return json(502, { error: String((e && e.message) || e) + ' [colo ' + ((req.cf && req.cf.colo) || '?') + ']' });
    }
  },
};
async function handle(req, env) { return handleObj.fetch(req, env); }