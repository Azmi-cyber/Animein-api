// Mengumpulkan SEMUA episode (halaman 1..terakhir) dan mempelajari pola URL halaman nonton.
const cfg = require('./config');
const { walk, pick } = require('./utils/helpers');

const EP_KEY = /^(episodes?|eps|episode_?list)$/i;
const PAGE_PARAM = /^(page|p|pagenum|page_num|pageno|page_number|halaman|pg)$/i;
const LAST_PAGE_KEY = /^(last_?page|total_?pages?|page_?count|max_?page|pages|totalpage|lastpage)$/i;
const TOTAL_KEY = /^(total|total_?items?|total_?episodes?|count|total_?results?)$/i;

const hasId = (x) => x && typeof x === 'object' && !Array.isArray(x) && pick(x, ['id', 'episode_id', 'episodeId']) !== null;

// Cari array episode (mis. data.episode[]) di dalam satu payload JSON
const NUMLIKE = ['index', 'number', 'episode', 'eps', 'ep', 'episode_number', 'episodeNumber', 'no'];
const BAD = /recommend|related|similar|popular|trending|latest|schedule|jadwal|rekomendasi/i;
function extractEpisodeList(data) {
  let best = null; let loose = null;
  walk(data, (node, path) => {
    if (!Array.isArray(node) || !node.length) return;
    const key = String(path[path.length - 1] ?? '');
    const ok = node.filter(hasId);
    if (ok.length < node.length * 0.8) return;
    if (EP_KEY.test(key)) { if (!BAD.test(path.slice(0, -1).join('/')) && (!best || ok.length > best.length)) best = ok; return; }
    // pencarian longgar: nama key lain, tapi tiap item punya id + nomor + judul dan bukan daftar rekomendasi
    if (BAD.test(path.join('/'))) return;
    const numbered = ok.filter((x) => pick(x, NUMLIKE) !== null && pick(x, ['title', 'name', 'judul']) !== null && pick(x, ['poster', 'image', 'cover']) === null);
    if (numbered.length >= ok.length * 0.8 && (!loose || ok.length > loose.length)) loose = ok;
  });
  return best || loose;
}

// Cari respons XHR yang membawa daftar episode
function findEpisodeSource(jsonList) {
  let best = null;
  for (const j of jsonList || []) {
    const list = extractEpisodeList(j.data);
    if (list && (!best || list.length > best.list.length)) best = { url: j.url, data: j.data, list };
  }
  return best;
}

function pageInfo(src) {
  let param = null; let current = 1; let pathPage = false;
  try {
    const u = new URL(src.url);
    for (const k of u.searchParams.keys()) if (PAGE_PARAM.test(k)) param = k;
    if (param) current = Number(u.searchParams.get(param)) || 1;
    else if (/\/\d+\/?$/.test(u.pathname)) pathPage = true;
  } catch {}
  let lastPage = null; let total = null;
  walk(src.data, (node) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    for (const [k, v] of Object.entries(node)) {
      if (v === null || typeof v === 'object') continue;
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) continue;
      if (LAST_PAGE_KEY.test(k)) lastPage = Math.max(lastPage || 0, n);
      else if (TOTAL_KEY.test(k)) total = Math.max(total || 0, n);
    }
  });
  return { param, current, pathPage, lastPage, total };
}

const idKey = (e) => String(pick(e, ['id', 'episode_id', 'episodeId']));
const OFFSET_PARAM = /^(offset|start|skip|from)$/i;
const LIMIT_PARAM = /^(limit|per_?page|page_?size|size|take|rows|count)$/i;
const PAGE_GUESS = ['page', 'p', 'pg', 'halaman', 'pageNum', 'page_num', 'pageNumber'];
const STEPS = [100, 50, 30, 25, 20, 10];

const withParam = (url, k, v) => { const u = new URL(url); u.searchParams.set(k, v); return u.href; };
const withPath = (url, v) => { const u = new URL(url); u.pathname = u.pathname.replace(/\/\d+(\/?)$/, `/${v}$1`); return u.href; };
const planUrl = (plan, v) => (plan.urlFor ? plan.urlFor(v) : plan.kind === 'path' ? withPath(plan.url, v) : withParam(plan.url, plan.k, v));

/**
 * Simpulkan pola pagination dari BEBERAPA respons episode yang sudah tertangkap (mis. hasil klik tab "1","101","201"...):
 * cari parameter angka yang berubah antar URL (endpoint sama) -> basis & langkah.
 */
function inferFromObserved(observed) {
  const groups = new Map();
  for (const o of observed || []) {
    let u; try { u = new URL(o.url); } catch { continue; }
    if (!/^https?:$/.test(u.protocol)) continue;
    const key = u.origin + u.pathname;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ u, url: o.url });
  }
  let best = null;
  for (const items of groups.values()) {
    if (items.length < 2) continue;
    const keys = new Set(); items.forEach((it) => it.u.searchParams.forEach((_, k) => keys.add(k)));
    for (const k of keys) {
      const vals = items.map((it) => it.u.searchParams.get(k));
      if (!vals.every((v) => v !== null && /^\d+$/.test(v))) continue;
      const nums = [...new Set(vals.map(Number))].sort((a, b) => a - b);
      if (nums.length < 2) continue;
      let step = Infinity; for (let i = 1; i < nums.length; i++) step = Math.min(step, nums[i] - nums[i - 1]);
      const maxV = nums[nums.length - 1];
      const plan = { kind: step === 1 && !OFFSET_PARAM.test(k) ? 'page' : 'offset', k, base: maxV, step, url: items.find((it) => Number(it.u.searchParams.get(k)) === maxV).url, observed: true };
      if (!best || nums.length > best.n) best = { plan, n: nums.length };
    }
  }
  return best && best.plan;
}

/**
 * Tanpa tahu semantik parameter: coba (a) naikkan limit, (b) tiap param angka sebagai "page" (+1/-1) DAN sebagai
 * "awal jendela" (+/- 100,50,30,...). Yang menghasilkan episode baru dipakai.
 */
async function discover(src, fetchMany, animeId, known) {
  const u = new URL(src.url); const len = src.list.length; const tries = [];
  for (const [k, v] of u.searchParams) {
    if (!/^\d+$/.test(v) || v === String(animeId)) continue;
    const b = Number(v);
    if (LIMIT_PARAM.test(k)) { [2000, 500, 200].forEach((n) => tries.push({ kind: 'limit', k, url: withParam(src.url, k, n) })); continue; }
    if (!OFFSET_PARAM.test(k)) {
      tries.push({ kind: 'page', k, base: b, step: 1, url: src.url, probe: withParam(src.url, k, b + 1) });
      if (b > 1) tries.push({ kind: 'page', k, base: b, step: 1, url: src.url, probe: withParam(src.url, k, b - 1) });
    }
    for (const st of [...new Set([len, ...STEPS])].filter((x) => x > 1)) {
      tries.push({ kind: 'offset', k, base: b, step: st, url: src.url, probe: withParam(src.url, k, b + st) });
      if (b - st >= 0) tries.push({ kind: 'offset', k, base: b, step: st, url: src.url, probe: withParam(src.url, k, b - st) });
    }
  }
  for (const k of PAGE_GUESS) if (!u.searchParams.has(k)) tries.push({ kind: 'page', k, base: 1, step: 1, guessed: true, url: src.url, probe: withParam(src.url, k, 2) });
  const m = u.pathname.match(/\/(\d+)\/?$/);
  if (m) tries.push({ kind: 'path', base: Number(m[1]), step: 1, url: src.url, probe: withPath(src.url, Number(m[1]) + 1) });
  if (!tries.length) return null;

  const res = await fetchMany(tries.map((t) => t.probe || t.url));
  let bestLimit = null; const ok = [];
  res.forEach((data, i) => {
    const list = data ? extractEpisodeList(data) : null; const t = tries[i];
    if (!list || !list.length) return;
    if (t.kind === 'limit') { if (list.length > (bestLimit?.list.length || len)) bestLimit = { ...t, list }; return; }
    const fresh = list.filter((e) => !known.has(idKey(e))).length;
    if (fresh) ok.push({ t, list, fresh });
  });
  const pagesOk = ok.filter((x) => (x.t.kind === 'page' || x.t.kind === 'path') && !x.t.guessed && x.fresh >= x.list.length * 0.5);
  const offs = ok.filter((x) => x.t.kind === 'offset')
    .sort((a, b) => (b.list.length === b.t.step) - (a.list.length === a.t.step) || b.t.step - a.t.step);
  const pick = pagesOk[0] || offs[0] || ok.find((x) => x.t.guessed) || ok[0] || null;
  return { bestLimit, plan: pick ? { ...pick.t, url: src.url, list: pick.list } : null };
}

/**
 * Kumpulkan SEMUA episode. fetchMany = async (urls[]) => JSON[] (dijalankan di dalam browser).
 * extraLists: potongan daftar episode lain yang sudah tertangkap; observed: [{url,list}] untuk menyimpulkan pola.
 */
async function collectEpisodes(src, fetchMany, animeId, extraLists = [], observed = []) {
  const byId = new Map(); const warnings = [];
  const add = (list) => { let n = 0; for (const e of list || []) { const k = idKey(e); if (!byId.has(k)) { byId.set(k, e); n++; } } return n; };
  add(src.list); extraLists.forEach(add);
  let fetched = 1; let mode = 'single';
  const take = (res) => { let added = 0; res.forEach((d) => { const l = d ? extractEpisodeList(d) : null; if (l && l.length) { fetched++; added += add(l); } }); return added; };

  // maju (d=1,2,3..) lalu mundur; setiap pola dipakai untuk menyapu seluruh rentang
  const sweep = async (plan) => {
    const valueAt = (d) => plan.base + d * plan.step;
    for (let d = 1; d <= 150; d += 4) {
      const ds = [d, d + 1, d + 2, d + 3];
      if (!take(await fetchMany(ds.map((x) => planUrl(plan, valueAt(x)))))) break;
    }
    const back = new Set();
    if (plan.observed) back.add(plan.base);   // nilai basis sendiri juga diambil
    const floor = plan.kind === 'offset' ? 0 : 1;
    for (let d = 1; d <= 150; d++) { const v = plan.base - d * plan.step; if (v < floor) break; back.add(v); }
    if (plan.kind === 'offset') { [1, 0].forEach((v) => { if (v < plan.base) back.add(v); }); }
    const vals = [...back];
    for (let i = 0; i < vals.length; i += 5) take(await fetchMany(vals.slice(i, i + 5).map((v) => planUrl(plan, v))));
  };

  if (cfg.EPISODES_API_TEMPLATE) {
    mode = 'template';
    const cur = Number((src.url.match(/[?&](?:page|p)=(\d+)/) || [])[1]) || 1;
    const tpl = (pg) => cfg.EPISODES_API_TEMPLATE.replace(/\{id\}|\{animeId\}/g, animeId).replace(/\{page\}/g, pg);
    await sweep({ kind: 'page', base: cur, step: 1, urlFor: tpl });
  } else {
    let plan = inferFromObserved(observed);
    if (plan) mode = 'observed';
    if (!plan) {
      const found = await discover(src, fetchMany, animeId, new Set(byId.keys()));
      let base = src;
      if (found && found.bestLimit) {
        fetched++; add(found.bestLimit.list); mode = 'limit';
        const nv = new URL(found.bestLimit.url).searchParams.get(found.bestLimit.k);
        base = { ...src, url: withParam(src.url, found.bestLimit.k, nv), list: [...byId.values()] };
      }
      let hit = found && found.plan;
      if (mode === 'limit' && !hit) { const f2 = await discover(base, fetchMany, animeId, new Set(byId.keys())); hit = f2 && f2.plan; }
      if (hit) {
        add(hit.list); fetched++;
        plan = { kind: hit.kind, k: hit.k, base: hit.base, step: hit.step, url: base.url };
        mode = (mode === 'limit' ? 'limit+' : '') + (hit.kind === 'offset' ? `window/${hit.step}` : hit.kind);
      } else warnings.push('Pagination episode tidak ditemukan otomatis. Jika episode lama kurang, isi EPISODES_API_TEMPLATE (lihat diagnostics/xhr).');
    }
    if (plan) await sweep(plan);
  }
  return { items: [...byId.values()], pagesFetched: fetched, warnings, mode };
}

// ---------- Pola URL halaman nonton (dipelajari dari link di DOM) ----------
const learned = { episodeUrl: null, serverApi: null };
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function learnEpisodeTemplate(hrefs, eps, animeId) {
  const votes = new Map();
  const vote = (t) => votes.set(t, (votes.get(t) || 0) + 1);
  const sample = eps.filter((e) => e.id || e.number !== undefined).slice(0, 8);
  for (const e of sample) {
    const tryTok = (tok, name) => {
      if (tok === undefined || tok === null || tok === '') return;
      const re = new RegExp(`(^|[/=?&_-])${esc(tok)}($|[/?#&_-])`);
      for (const h of hrefs) {
        if (!re.test(h) || /\/anime\/\d+\/?$/.test(h)) continue;
        if (!/(episode|eps?|watch|nonton|play|stream)/i.test(h) && name === 'index') continue;
        let t = h.replace(re, (_, a, b) => `${a}{${name}}${b}`);
        if (animeId) t = t.replace(new RegExp(`(^|[/=?&_-])${esc(animeId)}($|[/?#&_-])`), (_, a, b) => `${a}{animeId}${b}`);
        vote(t);
        return;
      }
    };
    tryTok(e.id, 'epId');
    if (![...votes.keys()].length) tryTok(e.number, 'index');
  }
  let best = null; let bn = 0;
  for (const [t, n] of votes) if (n > bn) { best = t; bn = n; }
  if (best) learned.episodeUrl = best;
  return best;
}

function episodeUrl(ep, animeId) {
  const tpl = cfg.EPISODE_URL_TEMPLATE || learned.episodeUrl;
  if (!tpl) return null;
  if (/\{epId\}/.test(tpl) && !ep.id) return null;
  if (/\{index\}/.test(tpl) && ep.number === undefined) return null;
  return tpl.replace(/\{epId\}/g, ep.id ?? '').replace(/\{index\}/g, ep.number ?? '').replace(/\{animeId\}|\{id\}/g, animeId);
}

const learnServerApi = (url, epId) => {
  if (url && epId && String(url).includes(String(epId))) learned.serverApi = String(url).replace(String(epId), '{id}');
};
const serverApiUrl = (epId) => {
  const tpl = cfg.SERVER_API_TEMPLATE || learned.serverApi;
  return tpl ? tpl.replace(/\{id\}|\{epId\}/g, epId) : null;
};

module.exports = {
  extractEpisodeList, findEpisodeSource, collectEpisodes, pageInfo,
  learnEpisodeTemplate, episodeUrl, learnServerApi, serverApiUrl, learned,
};
