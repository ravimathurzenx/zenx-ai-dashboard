// Dates, metrics, formatting and HTTP helpers shared by the server

/* ----------------------------- Dates (YYYY-MM-DD strings) ----------------------------- */

function todayIn(tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function hourIn(tz) { // fractional hour of the day, e.g. 14.5
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const h = Number(parts.find(p => p.type === 'hour').value) % 24;
  const m = Number(parts.find(p => p.type === 'minute').value);
  return h + m / 60;
}

function shift(ymd, days) {
  const d = new Date(ymd + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 864e5) + 1; }

function eachDay(a, b) {
  const out = [];
  for (let d = a; d <= b; d = shift(d, 1)) out.push(d);
  return out;
}

function daysInMonth(ymd) {
  const [y, m] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;

const PRESETS = {
  today: 'Today', yesterday: 'Yesterday', last7: 'Last 7 days', last14: 'Last 14 days',
  last30: 'Last 30 days', this_month: 'This month', last_month: 'Last month', custom: 'Custom',
};

function resolveRange(preset, tz, from, to) {
  const t = todayIn(tz);
  let a, b;
  if (preset === 'custom' && YMD.test(from || '') && YMD.test(to || '') && from <= to && to <= t && daysBetween(from, to) <= 93) {
    a = from; b = to;
  } else {
    if (!PRESETS[preset] || preset === 'custom') preset = 'last7'; // unknown or invalid custom range
    switch (preset) {
      case 'today': a = b = t; break;
      case 'yesterday': a = b = shift(t, -1); break;
      case 'last14': a = shift(t, -14); b = shift(t, -1); break;
      case 'last30': a = shift(t, -30); b = shift(t, -1); break;
      case 'this_month': a = t.slice(0, 8) + '01'; b = t; break;
      case 'last_month': b = shift(t.slice(0, 8) + '01', -1); a = b.slice(0, 8) + '01'; break;
      default: a = shift(t, -7); b = shift(t, -1);
    }
  }
  const len = daysBetween(a, b);
  return { preset, label: PRESETS[preset] || 'Last 7 days', from: a, to: b, days: len, prevFrom: shift(a, -len), prevTo: shift(a, -1), today: t };
}

/* ----------------------------- Metrics ----------------------------- */

const SUMS = ['spend', 'impressions', 'clicks', 'visits', 'results', 'revenue'];

function emptyTotals() { const t = {}; SUMS.forEach(k => { t[k] = 0; }); return t; }

function addRow(t, r) { SUMS.forEach(k => { t[k] += Number(r[k]) || 0; }); return t; }

function ratios(t) {
  t.ctr = t.impressions ? t.clicks / t.impressions : null;
  t.cpc = t.clicks ? t.spend / t.clicks : null;
  t.cpm = t.impressions ? t.spend / t.impressions * 1000 : null;
  t.cpv = t.visits ? t.spend / t.visits : null;          // cost per visit (landing page view / click)
  t.cvr = t.visits ? t.results / t.visits : null;        // visit → result rate
  t.cpr = t.results ? t.spend / t.results : null;        // cost per result
  t.roas = t.spend && t.revenue ? t.revenue / t.spend : null;
  return t;
}

function agg(rows) { const t = emptyTotals(); rows.forEach(r => addRow(t, r)); return ratios(t); }

function groupBy(rows, keyFn) {
  const m = new Map();
  rows.forEach(r => { const k = keyFn(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); });
  return m;
}

function round(t, dp = 2) {
  const o = {};
  Object.keys(t).forEach(k => {
    const v = t[k];
    o[k] = typeof v === 'number' ? Number(v.toFixed(k === 'ctr' || k === 'cvr' ? 5 : dp)) : v;
  });
  return o;
}

/* ----------------------------- Formatting (server-side alert text) ----------------------------- */

function money(n, cur, dp = 0) {
  if (n == null || !isFinite(n)) return '–';
  try {
    return new Intl.NumberFormat(cur === 'INR' ? 'en-IN' : 'en-US', {
      style: 'currency', currency: cur, minimumFractionDigits: dp, maximumFractionDigits: dp,
    }).format(n);
  } catch (e) { return cur + ' ' + n.toFixed(dp); }
}
function num(n, cur) { return n == null ? '–' : Math.round(n).toLocaleString(cur === 'INR' ? 'en-IN' : 'en-US'); }
function pct(x, dp = 1) { return x == null || !isFinite(x) ? '–' : (x * 100).toFixed(dp) + '%'; }

/* ----------------------------- HTTP ----------------------------- */

const sleep = ms => new Promise(r => setTimeout(r, ms));
const META_TRANSIENT = [1, 2, 4, 17, 32, 341, 613, 80000, 80004];

function errorMessage(body) {
  if (!body) return '';
  const b = Array.isArray(body) ? body[0] || {} : body;
  const e = b.error || b;
  if (typeof e === 'string') return e;
  let msg = e.message || e.error_description || b.message || '';
  const det = e.details && e.details[0] && e.details[0].errors && e.details[0].errors[0];
  if (det && det.message) msg += ' – ' + det.message;
  return msg;
}

async function httpJson(url, opts = {}) {
  const { method = 'GET', headers = {}, body, retries = 3, timeoutMs = 60000 } = opts;
  const waits = [0, 2000, 6000, 15000, 30000];
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await sleep(waits[attempt] || 30000);
    let res, text;
    try {
      res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
      text = await res.text();
    } catch (err) {
      last = new Error('Network error: ' + err.message);
      continue;
    }
    let json;
    try { json = text ? JSON.parse(text) : {}; } catch (_) { json = { message: text.slice(0, 300) }; }
    const apiErr = !Array.isArray(json) && json && json.error;
    if (res.ok && !apiErr) return json;
    const err = new Error(errorMessage(json) || ('HTTP ' + res.status));
    err.status = res.status;
    last = err;
    const code = apiErr && apiErr.code;
    const transient = res.status >= 500 || res.status === 429 || (apiErr && (apiErr.is_transient || META_TRANSIENT.includes(code)));
    if (!transient) throw err;
  }
  throw last;
}

function hashId(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

module.exports = {
  todayIn, hourIn, shift, daysBetween, eachDay, daysInMonth, resolveRange, PRESETS,
  SUMS, emptyTotals, addRow, ratios, agg, groupBy, round,
  money, num, pct, httpJson, sleep, hashId,
};
