const axios = require('axios');
const dns = require('dns').promises;
const net = require('net');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');
const cfg = require('./config');
const { verifyToken, signToken } = require('./utils/helpers');
const { fetchBinary } = require('./browser');

const http = require('http');
const https = require('https');
// koneksi langsung dengan keep-alive: jauh lebih cepat untuk video/segmen & banyak poster
const directHttp = new http.Agent({ keepAlive: true, maxSockets: 64 });
const directHttps = new https.Agent({ keepAlive: true, maxSockets: 64 });
const mediaAgents = () => {
  const p = cfg.MEDIA_VIA_PROXY ? cfg.randomProxy() : null;
  if (p) { const a = agentFor(p); return { http: a, https: a }; }
  return { http: directHttp, https: directHttps };
};

const agentFor = (proxy) => {
  if (!proxy) return undefined;
  return /^socks/i.test(proxy) ? new SocksProxyAgent(proxy) : new HttpsProxyAgent(proxy);
};

// ---- keamanan: tolak host internal (SSRF) & batasi video ke host yang dikenal ----
const isPrivateIp = (ip) => {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const l = ip.toLowerCase();
  if (l.startsWith('::ffff:')) return isPrivateIp(l.slice(7));
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe8') || l.startsWith('fe9') || l.startsWith('fea') || l.startsWith('feb');
};
const dnsCache = new Map();
async function isPublicHost(host) {
  if (!host || /^localhost$|\.local$|\.internal$/i.test(host)) return false;
  const hit = dnsCache.get(host);
  if (hit && hit.exp > Date.now()) return hit.ok;
  let ok = false;
  try {
    if (net.isIP(host)) ok = !isPrivateIp(host);
    else { const r = await dns.lookup(host, { all: true }); ok = r.length > 0 && r.every((x) => !isPrivateIp(x.address)); }
  } catch { ok = false; }
  dnsCache.set(host, { ok, exp: Date.now() + 5 * 60 * 1000 });
  return ok;
}
const allowedVideoHosts = new Set();
const allowHost = (h) => { if (h) allowedVideoHosts.add(String(h).toLowerCase()); };
const videoAllowed = (host) => {
  let baseHost = ''; try { baseHost = new URL(cfg.BASE).hostname; } catch {}
  return cfg.STREAM_HOST_RE.test(host) || cfg.PROXY_VIDEO_HOSTS.test(host) || host === baseHost || allowedVideoHosts.has(host.toLowerCase());
};

const isM3u8 = (url, ct) => /mpegurl/i.test(ct || '') || /\.m3u8(\?|$)/i.test(url);
const IMG_EXT = /\.(jpe?g|png|webp|gif|avif|svg|bmp)(\?|#|$)/i;
const imgOk = (ct, url) => /^image\//i.test(ct || '') || (/octet-stream/i.test(ct || '') && IMG_EXT.test(url));

const PLACEHOLDER = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420" viewBox="0 0 300 420"><rect width="300" height="420" fill="#1b1f2a"/><text x="150" y="215" fill="#6b7385" font-family="sans-serif" font-size="18" text-anchor="middle">No Poster</text></svg>`;

function rewriteM3u8(text, baseUrl, referer, selfBase) {
  const wrap = (u) => {
    try { const abs = new URL(u, baseUrl); allowHost(abs.hostname); return `${selfBase}/api/video?url=${encodeURIComponent(abs.href)}`; } catch { return u; }
  };
  return text.split(/\r?\n/).map((line) => {
    if (!line.trim()) return line;
    if (line.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${wrap(u)}"`);
    return wrap(line.trim());
  }).join('\n');
}

// agent: undefined -> langsung (keep-alive) | {http,https} | agent proxy
const get = (url, headers, agent) => {
  const a = agent === undefined ? { http: directHttp, https: directHttps } : (agent && agent.http ? agent : { http: agent, https: agent });
  return axios.get(url, {
    responseType: 'stream', headers, httpAgent: a.http, httpsAgent: a.https, proxy: false,
    maxRedirects: 5, validateStatus: () => true, timeout: 25000, decompress: false,
  });
};

// ---- Gambar: 3 lapis fallback lalu placeholder, supaya poster tidak pernah "pecah" ----
async function handleImage(req, res, data) {
  const send = (buf, type) => {
    res.set({ 'Access-Control-Allow-Origin': '*', 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
    return res.status(200).send(buf);
  };
  const base = { 'User-Agent': cfg.UA, Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8', 'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8' };
  let selfOrigin = ''; try { selfOrigin = new URL(data.u).origin + '/'; } catch {}

  // percobaan: [referer, pakai proxy?]  (tanpa header Origin — browser tidak mengirimnya untuk <img>)
  const attempts = [[data.r, false], [selfOrigin, false], [null, false], [selfOrigin, true]];
  for (const [ref, useProxy] of attempts) {
    try {
      const up = await get(data.u, { ...base, ...(ref ? { Referer: ref } : {}) }, useProxy ? agentFor(cfg.randomProxy()) : undefined);
      const ct = up.headers['content-type'] || '';
      if (up.status < 400 && imgOk(ct, data.u)) {
        const chunks = []; for await (const c of up.data) chunks.push(c);
        return send(Buffer.concat(chunks), /octet-stream/i.test(ct) ? 'image/jpeg' : ct);
      }
      up.data.destroy();
    } catch {}
  }
  // lapis terakhir: ambil lewat Chromium (lolos Cloudflare / hotlink)
  try {
    const r = await fetchBinary(data.u, data.r);
    if (r.status < 400 && imgOk(r.type, data.u) && r.buf.length) return send(r.buf, r.type || 'image/jpeg');
  } catch {}
  res.set({ 'Access-Control-Allow-Origin': '*', 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
  return res.status(200).send(PLACEHOLDER);
}

// Endpoint lama (token bertanda tangan) tetap didukung
async function handleProxy(req, res, selfBase) {
  const data = verifyToken(req.query.t);
  if (!data) return res.status(403).json({ success: false, error: 'Token proxy tidak valid' });
  if (data.i) return handleImage(req, res, data);
  return streamUpstream(req, res, data, selfBase);
}

// Endpoint baru: /api/image?url=...  dan  /api/video?url=...
async function handleApi(req, res, selfBase, kind) {
  let u;
  try { u = new URL(String(req.query.url || '')); } catch { return res.status(400).json({ success: false, error: 'Parameter url tidak valid' }); }
  if (!/^https?:$/.test(u.protocol)) return res.status(400).json({ success: false, error: 'Hanya http/https' });
  if (!(await isPublicHost(u.hostname))) return res.status(403).json({ success: false, error: 'Host tidak diizinkan' });
  if (kind === 'video' && !videoAllowed(u.hostname)) return res.status(403).json({ success: false, error: 'Host video tidak diizinkan (tambahkan lewat PROXY_VIDEO_HOSTS)' });
  const data = { u: u.href, r: cfg.BASE + '/', ...(kind === 'image' ? { i: 1 } : {}) };
  return kind === 'image' ? handleImage(req, res, data) : streamUpstream(req, res, data, selfBase);
}

async function streamUpstream(req, res, data, selfBase) {
  const headers = {
    'User-Agent': cfg.UA,
    Referer: data.r,
    Origin: new URL(data.r).origin,
    Accept: req.headers.accept || '*/*',
    'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
  };
  if (req.headers.range) headers.Range = req.headers.range;

  try {
    const up = await get(data.u, headers, mediaAgents());
    const ct = up.headers['content-type'] || '';
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Expose-Headers', 'Content-Length,Content-Range,Accept-Ranges');

    if (isM3u8(data.u, ct) && up.status < 400) {
      const chunks = [];
      for await (const c of up.data) chunks.push(c);
      const finalUrl = up.request?.res?.responseUrl || data.u;
      const body = rewriteM3u8(Buffer.concat(chunks).toString('utf8'), finalUrl, data.r, selfBase);
      res.status(200).set('Content-Type', 'application/vnd.apple.mpegurl').set('Cache-Control', 'no-store');
      return res.send(body);
    }

    res.status(up.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      if (up.headers[h]) res.set(h, up.headers[h]);
    }
    res.set('Cache-Control', 'public, max-age=300');
    up.data.on('error', () => res.destroy());
    req.on('close', () => up.data.destroy());
    up.data.pipe(res);
  } catch (e) {
    if (!res.headersSent) res.status(502).json({ success: false, error: 'Gagal mengambil sumber: ' + e.message });
  }
}

module.exports = { handleProxy, handleApi, allowHost, isPublicHost, videoAllowed };
