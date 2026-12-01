// Runs inside a sandboxed extension page (allowed to eval), embedded as a hidden
// iframe on the Tradara page. Receives bars + Pine source, runs PineTS, and posts back
// a compact, structured-clone-friendly result for the overlay renderer.
'use strict';

const queue = new Map(); // key -> latest job (older jobs for the same key are dropped)
let busy = false;

window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (!m || m.__pinetsOverlay !== true || m.type !== 'run') return;
  queue.set(m.key, { msg: m, reply: ev.source });
  pump();
});


// ---- built-in locked indicators: the Pine source ships scrambled in protected.pak.js and is only
// unscrambled here, inside the engine, when it runs. It is never sent back to the page or the manager.
const __pk = (() => {
  const K = ['1ead6b60', 'dd7dac61', 'e4cb9ca6', '611bf3af'];
  const R = new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
  function h(bytes) {
    const l = bytes.length, n = ((l + 9 + 63) >> 6) << 6, b = new Uint8Array(n); b.set(bytes); b[l] = 0x80;
    const dv = new DataView(b.buffer); dv.setUint32(n - 4, l * 8); dv.setUint32(n - 8, Math.floor(l / 0x20000000));
    const H = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]), W = new Uint32Array(64);
    const r = (x, k) => (x >>> k) | (x << (32 - k));
    for (let o = 0; o < n; o += 64) {
      for (let i = 0; i < 16; i++) W[i] = dv.getUint32(o + i * 4);
      for (let i = 16; i < 64; i++) W[i] = (r(W[i-2],17) ^ r(W[i-2],19) ^ (W[i-2] >>> 10)) + W[i-7] + (r(W[i-15],7) ^ r(W[i-15],18) ^ (W[i-15] >>> 3)) + W[i-16];
      let [a, b2, c, d, e, f, g, hh] = H;
      for (let i = 0; i < 64; i++) {
        const t1 = (hh + (r(e,6) ^ r(e,11) ^ r(e,25)) + ((e & f) ^ (~e & g)) + R[i] + W[i]) >>> 0;
        const t2 = ((r(a,2) ^ r(a,13) ^ r(a,22)) + ((a & b2) ^ (a & c) ^ (b2 & c))) >>> 0;
        hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b2; b2 = a; a = (t1 + t2) >>> 0;
      }
      H[0] += a; H[1] += b2; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += hh;
    }
    const out = new Uint8Array(32), ov = new DataView(out.buffer); for (let i = 0; i < 8; i++) ov.setUint32(i * 4, H[i]); return out;
  }
  const cache = new Map();
  return (id) => {
    if (cache.has(id)) return cache.get(id);
    const rec = self.__ptoPak && self.__ptoPak[id]; if (!rec) throw new Error('This built-in indicator is missing from the extension. Reinstall it.');
    const [iv, b64] = rec.split('.'); const bin = atob(b64), data = new Uint8Array(bin.length);
    let blk = h(new TextEncoder().encode(K.join('') + iv));
    for (let i = 0; i < bin.length; i++) { if (i % 32 === 0 && i) blk = h(blk); data[i] = bin.charCodeAt(i) ^ blk[i % 32]; }
    const src = new TextDecoder().decode(data); cache.set(id, src); return src;
  };
})();

async function pump() {
  if (busy) return;
  busy = true;
  try {
    while (queue.size) {
      const [key, job] = queue.entries().next().value;
      queue.delete(key);
      const out = await runJob(job.msg);
      job.reply.postMessage(out, '*');
    }
  } finally {
    busy = false;
  }
}

// ---------- symbol info + data provider ----------
// [mintick, pointvalue] for common CME/CBOT/NYMEX/COMEX futures roots
const FUTURES = {
  NQ: [0.25, 20], MNQ: [0.25, 2], ES: [0.25, 50], MES: [0.25, 5], YM: [1, 5], MYM: [1, 0.5],
  RTY: [0.1, 50], M2K: [0.1, 5], EMD: [0.1, 100],
  GC: [0.1, 100], MGC: [0.1, 10], SI: [0.005, 5000], SIL: [0.005, 1000], HG: [0.0005, 25000], MHG: [0.0005, 2500],
  PL: [0.1, 50], PA: [0.5, 100],
  CL: [0.01, 1000], MCL: [0.01, 100], QM: [0.025, 500], NG: [0.001, 10000], QG: [0.005, 2500], RB: [0.0001, 42000], HO: [0.0001, 42000],
  ZB: [1 / 32, 1000], UB: [1 / 32, 1000], ZN: [1 / 64, 1000], TN: [1 / 64, 1000], ZF: [1 / 128, 1000], ZT: [1 / 256, 2000],
  '6E': [0.00005, 125000], M6E: [0.0001, 12500], '6J': [0.0000005, 12500000], '6B': [0.0001, 62500], '6A': [0.00005, 100000],
  '6C': [0.00005, 100000], '6S': [0.00005, 125000], '6N': [0.00005, 100000], '6M': [0.00001, 500000],
  ZC: [0.25, 50], ZS: [0.25, 50], ZW: [0.25, 50], ZM: [0.1, 100], ZL: [0.01, 600], HE: [0.025, 400], LE: [0.025, 400], GF: [0.025, 500],
  BTC: [5, 5], MBT: [5, 0.1], ETH: [0.5, 50], MET: [0.05, 0.1],
};

function rootOf(symbol) {
  let s = String(symbol || '').toUpperCase().replace(/^\//, '');
  s = s.replace(/^[A-Z_]+:/, '').replace(/1!$|2!$/, '');
  const m = s.match(/^([A-Z0-9]+?)[FGHJKMNQUVXZ]\d{1,2}$/);
  return m ? m[1] : s;
}

function deriveTick(bars) {
  let best = Infinity;
  const from = Math.max(1, bars.length - 600);
  for (let i = from; i < bars.length; i++) {
    for (const d of [bars[i].close - bars[i - 1].close, bars[i].high - bars[i].low, bars[i].close - bars[i].open]) {
      const a = Math.abs(Math.round(d * 1e8) / 1e8);
      if (a > 0 && a < best) best = a;
    }
  }
  return Number.isFinite(best) ? best : 0.01;
}

function symbolInfo(symbol, bars, pvOverride) {
  const root = rootOf(symbol);
  const known = FUTURES[root];
  const mintick = known ? known[0] : deriveTick(bars);
  const pointvalue = pvOverride > 0 ? pvOverride : known ? known[1] : 1;
  const dec = Math.max(0, Math.min(8, Math.ceil(-Math.log10(mintick) - 1e-9)));
  return {
    ticker: root, tickerid: root, main_tickerid: root, root, prefix: '', current_contract: String(symbol || root),
    description: String(symbol || root), type: known ? 'futures' : 'unknown', currency: 'USD', basecurrency: '',
    timezone: 'America/New_York', session: '24x7', volumetype: 'base', country: 'US',
    mintick, pointvalue, minmove: Math.round(mintick * Math.pow(10, dec)) || 1, pricescale: Math.pow(10, dec), mincontract: 1,
  };
}

function tfToMs(tf) {
  const m = String(tf || '').trim().toUpperCase().match(/^(\d*)([SDWMH]?)$/);
  if (!m) return null;
  const n = m[1] ? parseInt(m[1], 10) : 1;
  switch (m[2]) {
    case 'S': return n * 1000;
    case 'H': return n * 3600000;
    case 'D': return n * 86400000;
    case 'W': return n * 7 * 86400000;
    case 'M': return n * 30 * 86400000;
    default: return n * 60000;
  }
}

// CME trading "session date" in New York time: a session starts 18:00 ET and belongs to the next day
const etFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
function sessionDate(t) {
  const parts = Object.fromEntries(etFmt.formatToParts(new Date(t + 6 * 3600000)).map((p) => [p.type, p.value]));
  return { y: +parts.year, mo: +parts.month, d: +parts.day };
}

function resample(bars, tf, chartMs) {
  const target = tfToMs(tf);
  if (!target || target < chartMs) return []; // lower timeframes can't be built from chart bars
  if (target === chartMs) return bars;
  const kind = String(tf).toUpperCase().replace(/^\d*/, '');
  const keyOf = (t) => {
    if (kind === 'D') { const s = sessionDate(t); return `${s.y}-${s.mo}-${s.d}`; }
    if (kind === 'W') {
      const s = sessionDate(t); const day = new Date(Date.UTC(s.y, s.mo - 1, s.d));
      const dow = (day.getUTCDay() + 6) % 7; return String(day.getTime() - dow * 86400000);
    }
    if (kind === 'M') { const s = sessionDate(t); return `${s.y}-${s.mo}`; }
    return String(Math.floor(t / target) * target);
  };
  const out = [];
  let cur = null, curKey = null;
  for (const b of bars) {
    const k = keyOf(b.openTime);
    if (k !== curKey) {
      if (cur) out.push(cur);
      curKey = k;
      const open = /^[DWM]$/.test(kind) ? b.openTime : Number(k);
      cur = { openTime: open, closeTime: /^[DWM]$/.test(kind) ? b.closeTime : open + target - 1, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
    } else {
      cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume;
      if (/^[DWM]$/.test(kind)) cur.closeTime = b.closeTime;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function makeProvider(bars, chartTf, chartMs, info) {
  const cache = new Map();
  return {
    configure() {},
    async getSymbolInfo() { return info; },
    async getMarketData(tickerId, tf, limit, sDate, eDate) {
      if (rootOf(tickerId) !== info.root) return []; // other symbols aren't available from the chart
      const key = String(tf);
      let data = String(tf) === String(chartTf) ? bars : cache.get(key);
      if (!data) { data = resample(bars, tf, chartMs); cache.set(key, data); }
      if (sDate) data = data.filter((b) => b.openTime >= sDate);
      if (eDate) data = data.filter((b) => b.openTime <= eDate);
      if (limit && data.length > limit) data = data.slice(data.length - limit);
      return data;
    },
  };
}

// Clean up common copy/paste problems and catch non-Pine code with a readable message
function prepareSource(src) {
  let s = String(src || '')
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[   ]/g, ' ')
    .replace(/[​-‍⁠]/g, '')
    .replace(/[“”„]/g, '"')
    .replace(/[‘’]/g, "'");
  const fence = s.match(/```[\w-]*\n([\s\S]*?)```/);
  if (fence) s = fence[1];
  s = s.replace(/^[ \t]*\/?[ \t]*@version/m, '//@version'); // repair "/@version" or "@version"
  if (/\/\/\s*@version\s*=\s*tradarascript/i.test(s)) {
    throw new Error("This is TradaraScript (Tradara's own script language), not Pine Script. Paste the original Pine Script (//@version=5 or 6) instead.");
  }
  const v = s.match(/\/\/\s*@version\s*=\s*(\d+)/);
  if (!v) {
    if (/^\s*(indicator|strategy|study)\s*\(/m.test(s)) s = '//@version=6\n' + s;
    else throw new Error('No indicator(...) or strategy(...) declaration and no //@version line found. Is this Pine Script?');
  } else if (+v[1] < 5) {
    throw new Error(`Pine Script v${v[1]} isn't supported. PineTS needs v5 or v6 (in TradingView's Pine Editor use "Convert code to v5").`);
  }
  return s;
}

// RSI (Wilder / RMA, same as Pine's ta.rsi) on closes
function rsiSeries(bars, len) {
  const n = bars.length, out = new Array(n).fill(null);
  if (n <= len) return out;
  let ag = 0, al = 0;
  for (let i = 1; i < n; i++) {
    const ch = bars[i].close - bars[i - 1].close;
    const g = ch > 0 ? ch : 0, l = ch < 0 ? -ch : 0;
    if (i <= len) {
      ag += g; al += l;
      if (i < len) continue;
      ag /= len; al /= len;
    } else {
      ag = (ag * (len - 1) + g) / len;
      al = (al * (len - 1) + l) / len;
    }
    out[i] = al === 0 ? 100 : ag === 0 ? 0 : 100 - 100 / (1 + ag / al);
  }
  return out;
}

// EMA Rejections voice alerts: green arrow with RSI below the level, orange arrow with RSI above it.
// Returns undefined for scripts without plotarrow() so the extension knows alerts don't apply.
function alertSignals(m, bars, plots) {
  const arrow = plots.find((p) => p.style === 'arrow');
  if (!arrow || !(m.script.builtin === 'ema-rejections' || /EMA Confirmation Break/.test(m.script.code || ''))) return undefined;
  return qualifying(arrow.values, bars, m.alerts || {}, m.lastBarForming);
}

// ---------- multi-timeframe alerts ----------
// Build higher-timeframe candles from the chart's candles. Minute timeframes line up with the clock;
// hour timeframes line up with the 6 PM ET futures session open (like TradingView's CME bars).
const etFmtMin = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
const etOffCache = new Map();
function etOffset(t) { // ms to add to UTC to get New York wall-clock time
  const h = Math.floor(t / 3600000);
  if (etOffCache.has(h)) return etOffCache.get(h);
  const p = Object.fromEntries(etFmtMin.formatToParts(new Date(h * 3600000)).map((x) => [x.type, x.value]));
  const off = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - h * 3600000;
  etOffCache.set(h, off);
  return off;
}

function resampleAligned(bars, target) {
  const out = [];
  let cur = null, curKey = null;
  for (const b of bars) {
    let start;
    if (target < 3600000) start = Math.floor(b.openTime / target) * target;
    else { const off = etOffset(b.openTime) + 6 * 3600000; start = Math.floor((b.openTime + off) / target) * target - off; }
    if (start !== curKey) {
      if (cur) out.push(cur);
      curKey = start;
      cur = { openTime: start, closeTime: start + target - 1, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
    } else {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close; cur.volume += b.volume;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function tfStrOf(ms) {
  if (ms < 60000) return Math.round(ms / 1000) + 'S';
  if (ms < 86400000) return String(Math.round(ms / 60000));
  return 'D';
}

function qualifying(arrowValues, bars, a, formingLast) {
  const len = Math.max(2, Math.round(Number(a.rsiLength) || 14));
  const level = Number.isFinite(Number(a.rsiLevel)) ? Number(a.rsiLevel) : 50;
  const rsi = rsiSeries(bars, len);
  const botLen = Math.round(Number(a.botRsiLength) || 0);
  const rsiB = botLen >= 2 && botLen !== len ? rsiSeries(bars, botLen) : null;
  const out = [];
  for (let i = 0; i < bars.length; i++) {
    const v = arrowValues[i];
    if (typeof v !== 'number' || v === 0 || rsi[i] === null) continue;
    const dir = v > 0 ? 1 : -1;
    // q = meets the RSI rule (green below the level, orange above it)
    const q = (dir === 1 && rsi[i] < level) || (dir === -1 && rsi[i] > level);
    const sig = { i, t: bars[i].openTime, dir, q, rsi: Math.round(rsi[i] * 10) / 10, price: bars[i].close, forming: !!formingLast && i === bars.length - 1 };
    if (rsiB) sig.rsiB = rsiB[i] === null ? null : Math.round(rsiB[i] * 10) / 10;
    out.push(sig);
  }
  return out;
}

const mtfCache = new Map(); // script|symbol|tf|settings -> { sig, signals, n }

// Signals for every timeframe the user picked in Alerts. Higher timeframes are built from the chart's
// candles and only from completed candles, so they're ready the moment that candle closes.
async function alertTimeframes(m, bars, chartSignals, src, inputs, info) {
  const a = m.alerts || {};
  const tfs = Array.isArray(a.tfs) ? [...new Set(a.tfs.map(Number).filter((x) => x > 0))] : [];
  if (!a.enabled || !tfs.length || !chartSignals) return [];
  const out = [];
  for (const ms of tfs) {
    if (ms === m.tfMs) { out.push({ ms, signals: chartSignals, n: bars.length }); continue; }
    if (ms < m.tfMs || ms % m.tfMs !== 0) { out.push({ ms, unsupported: true, signals: [] }); continue; }
    let rb = resampleAligned(bars, ms);
    if (rb.length && rb[rb.length - 1].openTime + ms > Date.now()) rb = rb.slice(0, -1); // drop the candle still forming
    const lenNeeded = Math.max(30, (Number(a.rsiLength) || 14) + 5);
    if (rb.length < lenNeeded) { out.push({ ms, tooShort: true, have: rb.length, need: lenNeeded, signals: [] }); continue; }
    const last = rb[rb.length - 1];
    const key = `${m.script.id}|${m.symbol}|${ms}|${JSON.stringify(inputs)}|${a.rsiLength}|${a.rsiLevel}|${a.botRsiLength || 0}`;
    const sig = `${rb.length}|${rb[0].openTime}|${last.openTime}|${last.close}|${last.high}|${last.low}`;
    const hit = mtfCache.get(key);
    if (hit && hit.sig === sig) { out.push({ ms, signals: hit.signals, n: hit.n }); continue; }
    const tfStr = tfStrOf(ms);
    const ind = new PineTSLib.Indicator(src, { ...inputs });
    const pine = new PineTS(makeProvider(rb, tfStr, ms, info), info.ticker, tfStr, rb.length);
    const ctx = await pine.run(ind);
    const arrowPlot = Object.values(ctx.plots || {}).find((p) => p && p.options && (p.options.colorup !== undefined || p.options.colordown !== undefined));
    const idx = new Map(rb.map((b, i) => [b.openTime, i]));
    const vals = new Array(rb.length).fill(null);
    for (const d of (arrowPlot && arrowPlot.data) || []) { const i = idx.get(d.time); if (i !== undefined) vals[i] = toNum(d.value); }
    const signals = qualifying(vals, rb, a, false);
    mtfCache.set(key, { sig, signals, n: rb.length });
    if (mtfCache.size > 200) mtfCache.delete(mtfCache.keys().next().value);
    out.push({ ms, signals, n: rb.length });
  }
  return out;
}

function cleanMeta(x) {
  try { return JSON.parse(JSON.stringify(x)); } catch (_) { return { name: String(x && x.name) }; }
}

// Max-trades-per-day guard: routes strategy.entry() through a wrapper that refuses new entries once
// `max` trades have been opened in the current day. Exits/closes are never blocked.
function injectDailyLimit(code, max, dayReset) {
  const m = /^[ \t]*strategy\s*\(/m.exec(code);
  if (!m) return { src: code, afterLine: 0, count: 0 };
  let i = code.indexOf('(', m.index), depth = 0, quote = null;
  for (; i < code.length; i++) {
    const ch = code[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') { depth--; if (depth === 0) break; }
  }
  let eol = code.indexOf('\n', i);
  if (eol < 0) { code += '\n'; eol = code.length - 1; }
  const head = code.slice(0, eol + 1), body = code.slice(eol + 1);
  const dayExpr = dayReset === 'midnight' ? 'dayofmonth(time, "America/New_York")' : 'dayofmonth(time + 6 * 3600000, "America/New_York")';
  const guard = [
    `__ptoDay = ${dayExpr}`,
    '__ptoTotal = strategy.closedtrades + strategy.opentrades',
    'var int __ptoBase = 0',
    'if __ptoDay != nz(__ptoDay[1], __ptoDay)',
    '    __ptoBase := nz(__ptoTotal[1])',
    `__ptoAllow = __ptoTotal - __ptoBase < ${max}`,
    '__pto_entry(id, direction, qty = na, limit = na, stop = na, oca_name = "", oca_type = strategy.oca.none, comment = "", alert_message = "", disable_alert = false) =>',
    '    if __ptoAllow',
    '        strategy.entry(id, direction, qty = qty, limit = limit, stop = stop, oca_name = oca_name, oca_type = oca_type, comment = comment, alert_message = alert_message, disable_alert = disable_alert)',
    '',
  ].join('\n');
  return {
    src: head + guard + body.replace(/\bstrategy\.entry\s*\(/g, '__pto_entry('),
    afterLine: head.split('\n').length - 1,
    count: guard.split('\n').length - 1,
  };
}

function col(c) {
  if (typeof c !== 'string') return null;
  const t = c.trim();
  if (!t || t === 'NaN' || t === 'na' || t === 'null' || t === 'undefined') return null;
  return t;
}

function toNum(v) {
  if (v === true) return 1;
  if (v === false) return 0;
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return v;
}

async function runJob(m) {
  const base = { __pinetsOverlay: true, type: 'result', key: m.key, reqId: m.reqId, scriptId: m.script.id, chartKey: m.chartKey };
  const t0 = performance.now();
  const meta = {};
  const warnings = [];
  let lineShift = null;
  try {
    const bars = m.bars.map((b) => ({
      openTime: b.t, closeTime: b.t + m.tfMs - 1,
      open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v || 0,
    }));
    if (!bars.length) throw new Error('No bars yet');
    const info = symbolInfo(m.symbol, bars, m.pointValueOverride);
    const provider = makeProvider(bars, m.tf || '1', m.tfMs, info);
    const cfg = m.settings || {};
    if (m.script.builtin) m.script = { ...m.script, code: __pk(m.script.builtin) };
    let src = prepareSource(m.script.code);
    // Bloop Pro: extra hidden outputs the trading bot reads (signal, trailing stop, TP1, TP2). Never drawn.
    if (m.script.builtin === 'bloop-pro') src += '\n' + [
      'plot(newLongEntry and inLongPosition ? 1 : newShortEntry and inShortPosition ? -1 : 0, "pto_bot_sig")',
      'plot(posTrail, "pto_bot_stop")',
      'plot(inLongPosition ? longTarget1 : inShortPosition ? shortTarget1 : na, "pto_bot_tp1")',
      'plot(inLongPosition ? longTarget2 : inShortPosition ? shortTarget2 : na, "pto_bot_tp2")',
      'plot(inLongPosition ? 1 : inShortPosition ? -1 : 0, "pto_bot_pos")',
    ].join('\n') + '\n';
    const declIsStrategy = /^\s*strategy\s*\(/m.test(src);
    if (declIsStrategy && Number(cfg.maxTradesPerDay) > 0) {
      const inj = injectDailyLimit(src, Math.floor(Number(cfg.maxTradesPerDay)), cfg.dayReset);
      src = inj.src; lineShift = inj;
    }
    const ind = new PineTSLib.Indicator(src, { ...(cfg.inputs || {}) });
    try { meta.inputs = ind.getInputsMeta().map(cleanMeta); } catch (_) {}
    try { meta.props = ind.getPropsMeta().filter((x) => x.mutable).map(cleanMeta); } catch (_) {}
    meta.declType = declIsStrategy ? 'strategy' : 'indicator';
    for (const [k, v] of Object.entries(cfg.props || {})) {
      if (v === undefined || v === null || v === '') continue;
      try { ind.prop[k] = v; } catch (e) { warnings.push(`Property ${k}: ${e.message}`); }
    }
    const pine = new PineTS(provider, info.ticker, m.tf || '1', bars.length);
    try { pine.setTimezone && pine.setTimezone(m.timezone || 'America/New_York'); } catch (_) {}
    const ctx = await pine.run(ind);

    const isStrategy = /^\s*strategy\s*\(/m.test(m.script.code);
    const decl = isStrategy ? (ctx.strategy && ctx.strategy.config) : ctx.indicator;
    if (decl) { try { meta.effective = JSON.parse(JSON.stringify(decl)); } catch (_) {} }
    const overlay = decl ? !!decl.overlay : false;
    const title = (decl && (decl.shorttitle || decl.title)) || m.script.name;

    // map bar open time -> index in the bars we sent
    const idxOf = new Map();
    for (let i = 0; i < bars.length; i++) idxOf.set(bars[i].openTime, i);
    const n = bars.length;

    const plots = [];
    const drawings = { labels: [], lines: [], boxes: [], linefills: [], polylines: [], tables: [] };

    for (const [key, p] of Object.entries(ctx.plots || {})) {
      const opts = p.options || {};
      if (key.startsWith('__')) {
        const last = p.data && p.data[p.data.length - 1];
        const items = (last && Array.isArray(last.value) ? last.value : []).filter((d) => d && !d._deleted);
        const bucket = key.replace(/__/g, '');
        if (drawings[bucket]) drawings[bucket] = items.map(cleanDrawing).map((o) => normDrawing(bucket, o));
        continue;
      }
      const style = opts.style || 'line';
      if (style === 'fill') {
        const colors = new Array(n).fill(null);
        for (const d of p.data || []) {
          const i = idxOf.get(d.time);
          if (i !== undefined) colors[i] = (d.options && d.options.color) !== undefined ? d.options.color : opts.color;
        }
        plots.push({ title: key, style: 'fill', plot1: opts.plot1, plot2: opts.plot2, color: col(opts.color), colors: colors.map(col) });
        continue;
      }
      const values = new Array(n).fill(null);
      const colors = new Array(n).fill(undefined);
      let anyColor = false;
      let shapes = null, locs = null;
      for (const d of p.data || []) {
        const i = idxOf.get(d.time);
        if (i === undefined) continue;
        values[i] = toNum(d.value);
        if (d.options && 'color' in d.options) { colors[i] = col(d.options.color); anyColor = true; }
        if (d.options && d.options.shape) { (shapes || (shapes = new Array(n).fill(null)))[i] = d.options.shape; }
        if (d.options && d.options.location) { (locs || (locs = new Array(n).fill(null)))[i] = d.options.location; }
      }
      const isArrow = opts.colorup !== undefined || opts.colordown !== undefined; // plotarrow()
      plots.push({
        title: p.title || key,
        style: isArrow ? 'arrow' : style,
        minheight: opts.minheight, maxheight: opts.maxheight,
        shapes, locs,
        color: isArrow ? (col(opts.colorup) || '#4CAF50') : col(opts.color),
        linewidth: opts.linewidth || 1,
        shape: opts.shape, location: opts.location, size: opts.size, char: opts.char, text: opts.text,
        textcolor: col(opts.textcolor),
        values,
        colors: anyColor ? colors : null,
      });
    }

    let strategy = null;
    if (isStrategy && ctx.strategy) {
      const s = ctx.strategy;
      const tr = (t) => ({
        entryId: t.entry_id, entryPrice: t.entry_price, entryBar: t.entry_bar_index, entryTime: t.entry_time,
        exitId: t.exit_id, exitPrice: t.exit_price, exitBar: t.exit_bar_index, exitTime: t.exit_time,
        size: t.size, profit: t.profit, status: t.status, entryComment: t.entry_comment, exitComment: t.exit_comment,
      });
      const closed = (s.closedtrades || []).map(tr);
      const open = (s.opentrades || []).map(tr);
      const wins = closed.filter((t) => (t.profit || 0) > 0);
      const losses = closed.filter((t) => (t.profit || 0) < 0);
      const gp = wins.reduce((a, t) => a + t.profit, 0);
      const gl = -losses.reduce((a, t) => a + t.profit, 0);
      // max drawdown on closed-trade equity curve (points * qty)
      let eq = 0, peak = 0, mdd = 0;
      for (const t of closed) { eq += t.profit || 0; peak = Math.max(peak, eq); mdd = Math.max(mdd, peak - eq); }
      strategy = {
        closed, open,
        stats: {
          netProfit: closed.reduce((a, t) => a + (t.profit || 0), 0),
          openProfit: num(s.openprofit),
          trades: closed.length, wins: wins.length, losses: losses.length,
          grossProfit: gp, grossLoss: gl,
          profitFactor: gl > 0 ? gp / gl : (gp > 0 ? Infinity : 0),
          maxDrawdown: mdd,
          positionSize: num(s.position_size),
          positionAvgPrice: num(s.position_avg_price),
        },
      };
    }

    // pull out the bot's hidden Bloop outputs (not shown on the chart)
    let bloop = null;
    {
      const tap = {};
      for (let k = plots.length - 1; k >= 0; k--) if (/^pto_bot_/.test(plots[k].title)) { tap[plots[k].title.slice(8)] = plots[k].values; plots.splice(k, 1); }
      if (tap.sig) {
        const rows = [];
        for (let i = Math.max(1, n - 6); i < n; i++) {
          const v = (a) => (a && typeof a[i] === 'number' && Number.isFinite(a[i]) ? a[i] : null);
          rows.push({ i, t: bars[i].openTime, close: bars[i].close, sig: v(tap.sig) || 0, stop: v(tap.stop), tp1: v(tap.tp1), tp2: v(tap.tp2), pos: v(tap.pos) || 0, forming: !!m.lastBarForming && i === n - 1 });
        }
        bloop = { n, rows };
      }
    }
    const chartSignals = alertSignals(m, bars, plots);
    let alertTfs = [];
    if (chartSignals) {
      try { alertTfs = await alertTimeframes(m, bars, chartSignals, src, { ...(cfg.inputs || {}) }, info); }
      catch (e) { warnings.push('Alert timeframes: ' + (e && e.message)); }
    }
    return {
      ...base, ok: true, ms: Math.round(performance.now() - t0),
      payload: { title, overlay, isStrategy, n, firstTime: bars[0].openTime, plots, drawings, strategy, pointValue: info.pointvalue, mintick: info.mintick,
        alertSignals: chartSignals, alertTfs, bloop },
      meta: { ...meta, plots: plots.map((x) => ({ title: x.title, style: x.style, color: x.color, linewidth: x.linewidth })) },
      warnings: warnings.concat((ctx.warnings || []).slice(0, 5).map(String)),
    };
  } catch (err) {
    let msg = (err && (err.message || String(err))) || 'Unknown error';
    if (m.script && m.script.builtin) msg = 'The built-in indicator failed to run' + (/No bars/.test(msg) ? ' (no bars yet)' : '') + '.';
    else if (lineShift) msg = msg.replace(/(at |\()(\d+):(\d+)/g, (all, pre, r, c) => (+r > lineShift.afterLine ? `${pre}${+r - lineShift.count}:${c}` : all));
    return { ...base, ok: false, error: msg, meta };
  }
}

function num(v) {
  if (v && typeof v === 'object' && 'value' in v) v = v.value;
  if (Array.isArray(v)) v = v[v.length - 1];
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

// PineTS's browser build passes named arguments of table.new()/table.cell() (bgcolor=…, tooltip=…) as one
// object stuck in the first optional slot. Spread such objects back into the right fields.
const TABLE_DEFAULTS = { bgcolor: '', frame_color: '', frame_width: 0, border_color: '', border_width: 0 };
const CELL_DEFAULTS = { width: 0, height: 0, text_color: '#000000', text_halign: 'center', text_valign: 'center', text_size: 'normal',
  bgcolor: '', tooltip: '', text_font_family: 'default', text_formatting: 'none' };
function unpackNamed(o, defaults, skip) {
  for (const [k, v] of Object.entries(o)) {
    if (skip.includes(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    o[k] = k in defaults ? defaults[k] : undefined;
    Object.assign(o, v);
  }
  return o;
}

// Pine defaults when PineTS leaves a color as "" (default) — na colors become null (invisible).
function normDrawing(kind, o) {
  const dflt = (v, d) => (v === '' || v === undefined ? d : col(v));
  if (kind === 'labels') { o.color = dflt(o.color, '#2962FF'); o.textcolor = dflt(o.textcolor, '#FFFFFF'); }
  else if (kind === 'lines') o.color = dflt(o.color, '#2962FF');
  else if (kind === 'boxes') { o.border_color = dflt(o.border_color, '#2962FF'); o.bgcolor = dflt(o.bgcolor, '#2962FF33'); o.text_color = dflt(o.text_color, '#000000'); }
  else if (kind === 'linefills') o.color = col(o.color);
  else if (kind === 'polylines') { o.line_color = dflt(o.line_color, '#2962FF'); o.fill_color = col(o.fill_color); }
  else if (kind === 'tables') {
    unpackNamed(o, TABLE_DEFAULTS, ['cells', 'merges']);
    o.bgcolor = col(o.bgcolor); o.frame_color = col(o.frame_color); o.border_color = col(o.border_color);
    o.cells = (Array.isArray(o.cells) ? o.cells : []).map((row) => (Array.isArray(row) ? row : []).map((c) => (c && typeof c === 'object' ? unpackNamed({ ...c }, CELL_DEFAULTS, ['_merge_parent']) : c)).map((c) => (c && typeof c === 'object' ? {
      text: c.text == null ? '' : String(c.text), width: Number(c.width) || 0, height: Number(c.height) || 0,
      text_color: dflt(c.text_color, '#000000'), bgcolor: col(c.bgcolor),
      text_halign: c.text_halign || 'center', text_valign: c.text_valign || 'center', text_size: c.text_size || 'normal',
      tooltip: c.tooltip || '', font: c.text_font_family || 'default', formatting: c.text_formatting || 'none',
      merged: !!c._merged, mergeParent: Array.isArray(c._merge_parent) ? c._merge_parent : null,
    } : null)));
  }
  return o;
}

function cleanDrawing(d) {
  const o = {};
  for (const [k, v] of Object.entries(d)) {
    if (k.startsWith('_')) continue;
    if (typeof v === 'function') continue;
    if (v && typeof v === 'object') {
      try { o[k] = JSON.parse(JSON.stringify(v)); } catch (_) {}
    } else o[k] = v;
  }
  return o;
}

window.parent.postMessage({ __pinetsOverlay: true, type: 'ready' }, '*');
