const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const cfg = require('./config');
const { fetchPage, fetchJsonInPage } = require('./browser');
const { parseHome, parseSearch, parseDetail, buildEpisodes } = require('./parsers');
const { collectEpisodes, extractEpisodeList: epList, learnEpisodeTemplate, episodeUrl, learnServerApi, serverApiUrl, extractEpisodeList } = require('./episodes');
const { findServers, chooseStreams } = require('./streams');
const { handleProxy, handleApi, allowHost } = require('./proxyStream');
const docs = require('./docs');
const { proxyUrl, imgUrl, origin, compact, cache } = require('./utils/helpers');

const app = express();
app.set('trust proxy', 1);
app.use(cors());
app.set('json spaces', 2); // JSON rapi (pretty print)
app.use(rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false }));

const ok = (res, data, meta) => res.json({ success: true, data, ...(meta ? { meta } : {}) });
const fail = (res, code, msg) => res.status(code).json({ success: false, error: msg });
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error(e); fail(res, 502, e.message || 'Scraping gagal'); });

// API key (opsional)
const guard = (req, res, next) => {
  if (!cfg.API_KEY) return next();
  const k = req.get('x-api-key') || req.query.apikey;
  return k === cfg.API_KEY ? next() : fail(res, 401, 'API key tidak valid');
};

const cached = async (key, fn) => {
  const hit = cache.get(key);
  if (hit) return hit;
  const v = await fn();
  cache.set(key, v);
  return v;
};

const onlyTarget = (u) => { try { return new URL(u).origin === new URL(cfg.BASE).origin; } catch { return false; } };

app.get('/', (req, res) => res.type('html').send(docs(origin(req))));
app.get('/health', (_, res) => ok(res, { status: 'ok', proxy: !!cfg.browserProxy, time: new Date().toISOString() }));
app.get('/proxy', (req, res) => handleProxy(req, res, origin(req)));
app.get('/api/image', (req, res) => handleApi(req, res, origin(req), 'image'));
app.get('/api/video', (req, res) => handleApi(req, res, origin(req), 'video'));

// ---------- /home (scrape beranda animeinweb) ----------
app.get('/home', guard, wrap(async (req, res) => {
  const { sections, source } = await cached('h:' + cfg.BASE, async () => parseHome(await fetchPage(cfg.BASE + '/')));
  const out = sections.map((s) => ({ ...s, items: s.items.map((i) => ({ ...i, poster: imgUrl(req, i.poster) })) }));
  ok(res, { total: out.length, sections: out }, { source });
}));

// ---------- /search ----------
app.get('/search', guard, wrap(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return fail(res, 400, 'Parameter q wajib diisi');
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const url = `${cfg.BASE}/search?q=${encodeURIComponent(q)}${page > 1 ? `&page=${page}` : ''}`;

  const { items, source } = await cached('s:' + url, async () => parseSearch(await fetchPage(url)));
  const results = items.map((i) => ({ ...i, poster: imgUrl(req, i.poster) }));
  ok(res, { query: q, page, total: results.length, results }, { source });
}));

// ---------- detail + SEMUA episode (halaman 1..terakhir) ----------
async function loadDetail(id) {
  const key = 'd:' + id;
  const hit = cache.get(key);
  if (hit) return hit;
  const detail = await loadDetailFresh(id);
  if (detail.episodes.length) cache.set(key, detail);   // hasil kosong tidak di-cache
  return detail;
}
async function loadDetailFresh(id) {
  return (async () => {
    // Episode & server video dimuat di halaman /anime/{id}?ep=1 (contoh: animeinweb.com/anime/1755?ep=1)
    let page = await fetchPage(`${cfg.BASE}/anime/${id}?ep=1`, { crawlEpisodes: true });
    let detail = parseDetail(page, id);
    if (!detail.episodes.length && !detail.episodeSource) {
      const p2 = await fetchPage(`${cfg.BASE}/anime/${id}`);
      const d2 = parseDetail(p2, id);
      if (d2.episodes.length || d2.episodeSource) { page = p2; detail = d2; }
    }
    detail.warnings = [];

    let src = detail.episodeSource;
    if (!src && cfg.EPISODES_API_TEMPLATE) {
      const url = cfg.EPISODES_API_TEMPLATE.replace(/\{id\}|\{animeId\}/g, id).replace(/\{page\}/g, 1);
      const [data] = await fetchJsonInPage([url]);
      const list = data && extractEpisodeList(data);
      if (list) src = { url, data, list };
    }
    if (src) {
      try {
        const extra = page.json.map((j) => epList(j.data)).filter(Boolean);   // semua potongan daftar episode yang tertangkap (mis. hasil klik rentang)
        const observed = page.json.map((j) => ({ url: j.url, list: epList(j.data) })).filter((o) => o.list && /^https?:/.test(o.url));
        const r = await collectEpisodes(src, fetchJsonInPage, id, extra, observed);
        detail.episodes = buildEpisodes(r.items, id);
        detail.paginationMode = r.mode; detail.tabsClicked = page.rangesClicked;
        detail.pages = r.pagesFetched;
        detail.warnings.push(...r.warnings);
        detail.source = 'json+pagination';
      } catch (e) { detail.warnings.push('Pagination episode gagal: ' + e.message); }
    } else if (!detail.episodes.length) {
      detail.warnings.push('Daftar episode tidak ditemukan di XHR/DOM; cek /debug atau isi EPISODES_API_TEMPLATE');
    }
    // Episode 1..terbaru harus utuh: nomor yang bolong dibuat dari pola halaman nonton ?ep=N (ditandai generated:true)
    if (detail.episodes.length) {
      const have = new Set(detail.episodes.map((e) => e.number));
      const maxN = Math.max(...detail.episodes.map((e) => e.number || 0));
      let gen = 0;
      if (Number.isInteger(maxN) && maxN > 0 && maxN <= 3000) {
        for (let n = 1; n <= maxN; n++) if (!have.has(n)) { detail.episodes.push({ number: n, title: `Episode ${n}`, generated: true }); gen++; }
        detail.episodes.sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
      }
      if (gen) detail.warnings.push(`${gen} nomor episode tidak ada di API sumber dan dibuat dari pola ?ep=N (generated:true)`);
    }
    if (!detail.episodes.length) {
      detail.diagnostics = {
        pageTitle: page.title, finalUrl: page.finalUrl, htmlLength: page.html.length,
        blockedByCloudflare: !!page.blocked,
        xhrSeen: page.requests.slice(0, 25),
        jsonCaptured: page.json.slice(0, 15).map((j) => ({ url: j.url, keys: j.data && typeof j.data === 'object' ? Object.keys(j.data).slice(0, 8) : typeof j.data })),
        hint: page.blocked ? 'Halaman diblok Cloudflare: ganti/aktifkan PROXY_URL residential' : 'Kirim isi diagnostics ini; atau isi EPISODES_API_TEMPLATE dengan URL XHR episode dari xhrSeen',
      };
    }
    // stream episode 1 sudah ada di halaman ini -> simpan, dan pelajari URL API server video untuk episode lain
    const ep1 = detail.episodes.find((e) => e.number === 1) || detail.episodes[0];
    if (ep1 && ep1.id) {
      const f = findServers(page.json);
      learnServerApi(f.apiUrl, ep1.id);
      const r1 = chooseStreams({ servers: f.servers, media: page.media, hostHits: page.hostHits, json: page.json, html: page.html, iframes: page.iframes });
      if (r1.streams.length) cache.set('e:' + ep1.id, { ...r1, referer: episodeUrl(ep1, id) || cfg.BASE + '/' });
    }
    learnEpisodeTemplate(detail.hrefs, detail.episodes, id);
    detail.meta.totalEpisodes = detail.episodes.length || detail.meta.totalEpisodes;
    delete detail.hrefs; delete detail.episodeSource;
    return detail;
  })();
}

// ---------- stream satu episode: server API -> halaman nonton; buang iklan, utamakan storage.animein ----------
async function resolveEpisode({ epId, pageUrl, animeId, key }) {
  return cached(key || 'e:' + (epId || pageUrl), async () => {
    let servers = []; let pg = null;
    const target = pageUrl || (epId ? episodeUrl({ id: epId }, animeId) : null);

    const api = epId && serverApiUrl(epId);
    if (api) {
      const [d] = await fetchJsonInPage([api]);
      if (d) servers = findServers([{ url: api, data: d }]).servers;
    }
    if (!servers.length) {
      if (!target) throw new Error('URL halaman nonton episode belum diketahui. Buka /nonton?id=<anime> dulu, atau isi EPISODE_URL_TEMPLATE / SERVER_API_TEMPLATE');
      pg = await fetchPage(target);
      let f = findServers(pg.json);
      servers = f.servers; learnServerApi(f.apiUrl, epId);
      if (!servers.length && !chooseStreams({ media: pg.media, hostHits: pg.hostHits, json: pg.json, html: pg.html }).streams.length) {
        pg = await fetchPage(target, { tryPlay: true });
        f = findServers(pg.json); servers = f.servers; learnServerApi(f.apiUrl, epId);
      }
    }
    const r = chooseStreams({ servers, media: pg?.media, hostHits: pg?.hostHits, json: pg?.json, html: pg?.html, iframes: pg?.iframes });
    return { ...r, referer: target || cfg.BASE + '/' };
  });
}

// streams: url = link ASLI (mis. https://storages.animein.net/...mp4), proxy = lewat /api/video?url=...
const wrapStreams = (req, r) => r.streams.map((s) => {
  allowHost(s.host);
  return compact({ ...s, proxy: proxyUrl(req, s.url) });
});
const apiKeyQ = () => (cfg.API_KEY ? '&apikey=' + encodeURIComponent(cfg.API_KEY) : '');

// Ambil URL video BANYAK episode sekaligus (dibatasi waktu). Urutan: cache -> API server (batch, cepat) -> buka halaman ?ep=N
async function resolveMany(episodes, animeId) {
  const epKey = (e) => 'e:' + (e.id || `${animeId}:${e.number}`);
  const deadline = Date.now() + cfg.RESOLVE_BUDGET_MS;
  const results = new Map();
  const left = () => deadline - Date.now();
  let todo = [];
  for (const e of episodes) {
    const hit = cache.get(epKey(e));
    if (hit) results.set(e, hit); else todo.push(e);
  }

  // 1) batch lewat API server (butuh template yang sudah dipelajari dari episode 1 / diisi manual)
  const withId = todo.filter((e) => e.id && serverApiUrl(e.id));
  for (let i = 0; i < withId.length && left() > 5000; i += 8) {
    const chunk = withId.slice(i, i + 8);
    let datas = [];
    try { datas = await fetchJsonInPage(chunk.map((e) => serverApiUrl(e.id))); } catch { break; }
    chunk.forEach((e, k) => {
      if (!datas[k]) return;
      const r = chooseStreams({ servers: findServers([{ url: serverApiUrl(e.id), data: datas[k] }]).servers });
      if (r.streams.length) { const v = { ...r, referer: episodeUrl(e, animeId) || cfg.BASE + '/' }; cache.set(epKey(e), v); results.set(e, v); }
    });
  }
  todo = todo.filter((e) => !results.has(e));

  // 2) sisanya: buka halaman nonton ?ep=N (lebih lambat, 3 paralel)
  let idx = 0;
  const worker = async () => {
    while (idx < todo.length && left() > 12000) {
      const e = todo[idx++];
      try { results.set(e, await resolveEpisode({ epId: e.id, pageUrl: episodeUrl(e, animeId), animeId, key: epKey(e) })); } catch {}
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return results;
}

// ---------- /nonton ----------
// Param: id (wajib) | resolve=0 (lewati URL video) | ep=N (hanya episode N) | from=&to= (rentang) | limit=
app.get('/nonton', guard, wrap(async (req, res) => {
  const id = String(req.query.id || '').trim();
  if (!/^[\w-]+$/.test(id)) return fail(res, 400, 'Parameter id tidak valid');

  const detail = await loadDetail(id);
  if (!detail.meta.title && !detail.episodes.length) return res.status(404).json({ success: false, error: 'Anime tidak ditemukan / halaman gagal dimuat (kemungkinan terblokir)', diagnostics: detail.diagnostics });

  const doResolve = !(req.query.resolve === '0' || req.query.resolve === 'false');
  const wantEp = req.query.ep ? Number(req.query.ep) : null;
  const from = req.query.from ? Number(req.query.from) : null;
  const to = req.query.to ? Number(req.query.to) : null;
  const limit = req.query.limit ? Math.max(1, parseInt(req.query.limit, 10)) : null;

  // seluruh episode tetap DITAMPILKAN (1 -> terbaru); parameter hanya membatasi episode mana yang di-resolve videonya
  let toResolve = detail.episodes;
  if (wantEp !== null) toResolve = toResolve.filter((e) => e.number === wantEp);
  if (from !== null) toResolve = toResolve.filter((e) => e.number >= from);
  if (to !== null) toResolve = toResolve.filter((e) => e.number <= to);
  if (limit) toResolve = toResolve.slice(0, limit);
  const resolved = doResolve ? await resolveMany(toResolve, id) : new Map();

  const episodes = [];
  let withVideo = 0;
  for (const e of detail.episodes) {
    const { _direct, _animeId, thumbnail, pageUrl, ...rest } = e;
    const item = { ...rest };
    const watchUrl = episodeUrl(e, id) || pageUrl;
    if (watchUrl) item.watchUrl = watchUrl;
    if (e.id) item.resolveUrl = `${origin(req)}/episode?id=${encodeURIComponent(e.id)}&anime=${id}${watchUrl ? '&url=' + encodeURIComponent(watchUrl) : ''}${apiKeyQ()}`;

    let r = resolved.get(e);
    if (!r && _direct && _direct.length) { const c = chooseStreams({ media: _direct }); if (c.streams.length) r = { ...c, referer: cfg.BASE + '/' }; }
    if (r && r.streams.length) {
      const streams = wrapStreams(req, r);
      item.video = streams[0].url;          // URL video asli terbaik
      item.videoProxy = streams[0].proxy;   // versi lewat /api/video?url=...
      item.streams = streams;               // semua kualitas
      withVideo++;
    }
    episodes.push(compact(item));
  }

  const anime = compact({ ...detail.meta, poster: imgUrl(req, detail.meta.poster) });
  const first = episodes[0]; const latest = episodes[episodes.length - 1];
  const nums = new Set(episodes.map((e) => e.number).filter((n) => Number.isInteger(n)));
  const maxN = Math.max(0, ...nums);
  const missing = []; for (let n = 1; n <= maxN && missing.length < 100; n++) if (!nums.has(n)) missing.push(n);
  const warnings = [...detail.warnings];
  if (missing.length) warnings.push(`Nomor episode yang tidak ada di sumber: ${missing.join(', ')}`);
  if (doResolve && withVideo < toResolve.length) warnings.push(`URL video baru terisi ${withVideo} dari ${toResolve.length} episode (batas waktu). Panggil lagi (hasil di-cache), atau pakai ?from=&to=, atau resolveUrl per episode`);

  ok(res, {
    anime, totalEpisodes: episodes.length,
    firstEpisode: first && first.number, latestEpisode: latest && latest.number,
    episodes,
  }, { source: detail.source, pagination: detail.paginationMode, pagesFetched: detail.pages, tabsClicked: detail.tabsClicked, videoResolved: withVideo, ...(warnings.length ? { warnings } : {}), ...(detail.diagnostics ? { diagnostics: detail.diagnostics } : {}) });
}));

// ---------- /episode?id=<episodeId>&anime=<animeId>[&url=<halaman nonton>]  |  /episode?url=... ----------
app.get('/episode', guard, wrap(async (req, res) => {
  const u = String(req.query.url || '');
  const epId = req.query.id ? String(req.query.id) : null;
  if (epId && !/^[\w-]+$/.test(epId)) return fail(res, 400, 'Parameter id tidak valid');
  if (!epId && !u) return fail(res, 400, 'Isi id (episode) atau url');
  if (u && !onlyTarget(u)) return fail(res, 400, 'url harus berasal dari ' + cfg.BASE);
  const r = await resolveEpisode({ epId, pageUrl: u || null, animeId: String(req.query.anime || '') });
  ok(res, { pageUrl: r.referer, streams: wrapStreams(req, r), embeds: r.embeds }, r.debug);
}));

// ---------- /debug (matikan di produksi) ----------
app.get('/debug', guard, wrap(async (req, res) => {
  if (!cfg.DEBUG) return fail(res, 404, 'Not found');
  const u = String(req.query.url || cfg.BASE);
  if (!onlyTarget(u)) return fail(res, 400, 'url harus berasal dari ' + cfg.BASE);
  const pg = await fetchPage(u, { tryPlay: req.query.play === '1' });
  ok(res, {
    finalUrl: pg.finalUrl,
    htmlLength: pg.html.length,
    title: (pg.html.match(/<title>([^<]*)/i) || [])[1],
    json: pg.json.map((j) => ({ url: j.url, preview: JSON.stringify(j.data).slice(0, 400) })),
    media: pg.media, hostHits: pg.hostHits, xhr: pg.requests, iframes: pg.iframes,
    servers: findServers(pg.json).servers,
    streamsChosen: chooseStreams({ media: pg.media, hostHits: pg.hostHits, json: pg.json, html: pg.html, iframes: pg.iframes }),
    sampleLinks: (pg.hrefs || []).filter((h) => /anime|episode|watch|nonton/i.test(h)).slice(0, 40),
  });
}));

app.use((_, res) => fail(res, 404, 'Endpoint tidak ditemukan. Lihat /home'));

module.exports = app;
