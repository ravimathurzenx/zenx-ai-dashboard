const path = require('path');
const crypto = require('crypto');
const express = require('express');

const { env, ROOT, getClients, getClient, configFile, setTargets, PLATFORMS } = require('./config');
const { getRows, getExtras, statusFor, clearCache, modeFor, testConnection } = require('./data');
const { computeAlerts, computePacing, PLATFORM_NAME, LEVEL_NAME } = require('./rules');
const { resolveRange, eachDay, agg, groupBy, round, emptyTotals, addRow, ratios, PRESETS } = require('./util');
const state = require('./state');
const ai = require('./ai');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '200kb' }));
app.use((req, res, next) => {
  res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  next();
});

/* ============================== AUTH ============================== */

const AUTH = !!env.DASHBOARD_PASSWORD;
const SECRET = env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
const sha = v => crypto.createHash('sha256').update(String(v)).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

function readSession(req) {
  const raw = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('zx_session='));
  if (!raw) return null;
  const [payload, sig] = raw.slice('zx_session='.length).split('.');
  if (!payload || !sig || !safeEq(sign(payload), sig)) return null;
  try {
    const s = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return s.exp > Date.now() ? s : null;
  } catch (_) { return null; }
}

const attempts = new Map();
app.post('/api/login', (req, res) => {
  if (!AUTH) return res.json({ ok: true, user: 'local' });
  const ip = req.ip;
  const a = attempts.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > 15 * 60000) { a.n = 0; a.t = Date.now(); }
  if (a.n >= 10) return res.status(429).json({ error: 'Too many attempts – try again in 15 minutes.' });
  const { name, password } = req.body || {};
  if (!safeEq(String(password || ''), env.DASHBOARD_PASSWORD)) {
    a.n++; attempts.set(ip, a);
    return setTimeout(() => res.status(401).json({ error: 'Wrong password' }), 500);
  }
  attempts.delete(ip);
  const user = String(name || 'ZenX team').trim().slice(0, 60) || 'ZenX team';
  const payload = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + 12 * 3600e3 })).toString('base64url');
  res.setHeader('Set-Cookie', `zx_session=${payload}.${sign(payload)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=43200${env.COOKIE_SECURE ? '; Secure' : ''}`);
  res.json({ ok: true, user });
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'zx_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

app.use('/api', (req, res, next) => {
  if (!AUTH) { req.user = 'local'; return next(); }
  const s = readSession(req);
  if (!s) return res.status(401).json({ error: 'login required' });
  req.user = s.u;
  next();
});

/* ============================== HELPERS ============================== */

const wrap = fn => (req, res) => fn(req, res).catch(err => {
  console.error(err);
  res.status(500).json({ error: err.message || 'Server error' });
});

function clientOr404(id, res) {
  const c = getClient(id);
  if (!c) res.status(404).json({ error: 'Unknown client' });
  return c;
}

const rangeFor = q => c => resolveRange(q.preset, c.timezone, q.from, q.to);

function publicClient(c) {
  return {
    id: c.id, name: c.name, currency: c.currency, timezone: c.timezone, sample: c.sample,
    resultLabel: c.resultLabel, resultUnit: c.resultUnit, goals: c.goals, budgets: c.budgets,
    platforms: Object.keys(c.platforms),
    configGoals: c.base && c.base.goals, configBudgets: c.base && c.base.budgets, targetsUpdated: c.targetsUpdated,
  };
}

async function openAlerts(client) {
  const all = await computeAlerts(client);
  return all.filter(a => !state.isResolved(a.id));
}

function counts(alerts) {
  const c = { urgent: 0, action: 0, opportunity: 0, watch: 0, total: alerts.length };
  alerts.forEach(a => { c[a.severity]++; });
  return c;
}

/* ============================== ROUTES ============================== */

app.get('/api/me', (req, res) => res.json({
  user: req.user, authEnabled: AUTH, aiEnabled: !!env.ANTHROPIC_API_KEY, presets: PRESETS,
  clients: getClients().map(publicClient), platformNames: PLATFORM_NAME, levelNames: LEVEL_NAME,
}));

app.get('/api/overview', wrap(async (req, res) => {
  const q = req.query;
  if (!q.client || q.client === 'all') {
    const list = await Promise.all(getClients().map(async c => {
      const r = rangeFor(q)(c);
      const [cur, prev, alerts, pacing] = await Promise.all([getRows(c, r.from, r.to), getRows(c, r.prevFrom, r.prevTo), openAlerts(c), computePacing(c)]);
      return {
        client: publicClient(c), range: r, kpis: round(agg(cur)), prev: round(agg(prev)),
        platforms: Object.keys(c.platforms).map(p => ({ platform: p, kpis: round(agg(cur.filter(x => x.platform === p))) })),
        alertCounts: counts(alerts), topAlert: alerts[0] || null, pacing: round(pacing.total), status: statusFor(c.id),
      };
    }));
    return res.json({ scope: 'all', clients: list, updatedAt: new Date().toISOString() });
  }
  const c = clientOr404(q.client, res); if (!c) return;
  const r = rangeFor(q)(c);
  const [cur, prev, alerts, pacing] = await Promise.all([getRows(c, r.from, r.to), getRows(c, r.prevFrom, r.prevTo), openAlerts(c), computePacing(c)]);
  const byDate = groupBy(cur, x => x.date);
  const byPrevDate = groupBy(prev, x => x.date);
  const prevDays = eachDay(r.prevFrom, r.prevTo);
  res.json({
    scope: 'client', client: publicClient(c), range: r,
    kpis: round(agg(cur)), prev: round(agg(prev)),
    days: eachDay(r.from, r.to).map((d, i) => ({
      date: d, ...round(agg(byDate.get(d) || [])), prevSpend: round(agg(byPrevDate.get(prevDays[i]) || [])).spend,
      prevResults: agg(byPrevDate.get(prevDays[i]) || []).results,
    })),
    platforms: Object.keys(c.platforms).map(p => ({
      platform: p, mode: modeFor(c, p), kpis: round(agg(cur.filter(x => x.platform === p))), prev: round(agg(prev.filter(x => x.platform === p))),
    })),
    alerts: alerts.slice(0, 5), alertCounts: counts(alerts), pacing: { total: round(pacing.total), platforms: pacing.platforms.map(x => round(x)), daysElapsed: pacing.daysElapsed, daysInMonth: pacing.daysInMonth },
    status: statusFor(c.id), updatedAt: new Date().toISOString(),
  });
}));

app.get('/api/performance', wrap(async (req, res) => {
  const q = req.query;
  const c = clientOr404(q.client, res); if (!c) return;
  const r = rangeFor(q)(c);
  const [cur, prev, extras] = await Promise.all([getRows(c, r.from, r.to), getRows(c, r.prevFrom, r.prevTo), getExtras(c)]);
  const platform = PLATFORMS.includes(q.platform) ? q.platform : null;
  const rows = platform ? cur.filter(x => x.platform === platform) : cur;
  const prevRows = platform ? prev.filter(x => x.platform === platform) : prev;

  // previous-period totals per entity, for change arrows
  const prevMap = {};
  prevRows.forEach(x => {
    [['c', x.campaignId], ['s', x.adsetId], ['a', x.adId]].forEach(([lvl, id]) => {
      const k = `${x.platform}|${lvl}|${id}`;
      addRow(prevMap[k] || (prevMap[k] = emptyTotals()), x);
    });
  });

  const tree = {};
  rows.forEach(x => {
    const ck = x.platform + '|' + x.campaignId;
    const camp = tree[ck] || (tree[ck] = { id: ck, level: 'campaign', platform: x.platform, name: x.campaign, t: emptyTotals(), kids: {} });
    addRow(camp.t, x);
    const set = camp.kids[x.adsetId] || (camp.kids[x.adsetId] = { id: ck + '|' + x.adsetId, level: 'adset', platform: x.platform, name: x.adset, t: emptyTotals(), kids: {} });
    addRow(set.t, x);
    const ad = set.kids[x.adId] || (set.kids[x.adId] = { id: ck + '|' + x.adsetId + '|' + x.adId, level: 'ad', platform: x.platform, name: x.ad, t: emptyTotals(), freq: extras.frequency[x.platform + ':' + x.adId] || null });
    addRow(ad.t, x);
  });
  const lvlKey = { campaign: 'c', adset: 's', ad: 'a' };
  const finish = (n) => {
    const rawId = n.id.split('|').pop();
    const p = prevMap[`${n.platform}|${lvlKey[n.level]}|${rawId}`];
    const out = { id: n.id, level: n.level, platform: n.platform, name: n.name, m: round(ratios(n.t)), prev: p ? round(ratios(p)) : null };
    if (n.freq) out.freq = n.freq;
    if (n.kids) out.children = Object.values(n.kids).map(finish).sort((a, b) => b.m.spend - a.m.spend);
    return out;
  };
  res.json({
    client: publicClient(c), range: r, platform: platform || 'all',
    totals: round(agg(rows)), campaigns: Object.values(tree).map(finish).sort((a, b) => b.m.spend - a.m.spend),
    status: statusFor(c.id), updatedAt: new Date().toISOString(),
  });
}));

app.get('/api/alerts', wrap(async (req, res) => {
  const id = req.query.client;
  const clients = !id || id === 'all' ? getClients() : [clientOr404(id, res)].filter(Boolean);
  if (!clients.length) return;
  const all = (await Promise.all(clients.map(c => computeAlerts(c)))).flat();
  const resolved = state.resolvedList();
  const tracked = new Set(state.tracker().filter(t => t.status !== 'Done').map(t => t.id));
  const list = all.map(a => Object.assign({}, a, { resolved: state.isResolved(a.id), resolvedBy: resolved[a.id] && resolved[a.id].by, tracked: tracked.has(a.id) }));
  res.json({ alerts: list, counts: counts(list.filter(a => !a.resolved)), tracker: state.tracker(id), updatedAt: new Date().toISOString() });
}));

app.post('/api/alerts/:id/:action', wrap(async (req, res) => {
  const { id, action } = req.params;
  const alert = req.body && req.body.alert;
  if (action === 'resolve') state.resolve(id, req.user, alert);
  else if (action === 'reopen') state.reopen(id);
  else if (action === 'track') state.track(id, req.user, alert);
  else return res.status(400).json({ error: 'Unknown action' });
  res.json({ ok: true });
}));

app.post('/api/tracker/:id', wrap(async (req, res) => {
  const s = req.body && req.body.status;
  if (!['In progress', 'Done', 'Blocked'].includes(s)) return res.status(400).json({ error: 'Bad status' });
  state.setTrackerStatus(req.params.id, s);
  res.json({ ok: true });
}));

app.get('/api/pacing', wrap(async (req, res) => {
  const id = req.query.client;
  const clients = !id || id === 'all' ? getClients() : [clientOr404(id, res)].filter(Boolean);
  if (!clients.length) return;
  const list = await Promise.all(clients.map(async c => {
    const p = await computePacing(c);
    return { client: publicClient(c), month: p.month, daysInMonth: p.daysInMonth, daysElapsed: p.daysElapsed, total: round(p.total), platforms: p.platforms.map(x => round(x)) };
  }));
  res.json({ clients: list, updatedAt: new Date().toISOString() });
}));

async function aiContext(body) {
  const q = { preset: body.preset, from: body.from, to: body.to };
  if (!body.client || body.client === 'all') return { ctx: await ai.allClientsContext(rangeFor(q)), key: 'all|' + JSON.stringify(q) + JSON.stringify(getClients().map(c => [c.goals, c.budgets])) };
  const c = getClient(body.client);
  if (!c) throw new Error('Unknown client');
  const r = rangeFor(q)(c);
  return { ctx: await ai.clientContext(c, r), key: `${c.id}|${r.from}|${r.to}|${JSON.stringify([c.goals, c.budgets])}` };
}

app.post('/api/ai/summary', wrap(async (req, res) => {
  const { ctx, key } = await aiContext(req.body || {});
  res.json(await ai.summary(ctx, key + (req.body.force ? '|' + Date.now() : '')));
}));

app.post('/api/ai/ask', wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.question || typeof b.question !== 'string') return res.status(400).json({ error: 'Ask a question' });
  const { ctx } = await aiContext(b);
  res.json(await ai.ask(ctx, b.question, b.history));
}));

// Goals & budget typed into the dashboard (Overview → Goals & budget)
app.post('/api/targets/:client', wrap(async (req, res) => {
  if (!getClient(req.params.client)) return res.status(404).json({ error: 'Unknown client' });
  try {
    const c = setTargets(req.params.client, req.body || {}, req.user);
    res.json({ ok: true, client: publicClient(c) });
  } catch (err) { res.status(400).json({ error: err.message }); }
}));

app.post('/api/refresh', (req, res) => { clearCache(); res.json({ ok: true }); });

app.get('/api/settings', wrap(async (req, res) => {
  const creds = {
    meta: { 'Access token': !!env.META_ACCESS_TOKEN, 'API version': env.META_API_VERSION },
    google: {
      'Developer token': !!env.GOOGLE_ADS_DEVELOPER_TOKEN, 'OAuth client': !!(env.GOOGLE_ADS_CLIENT_ID && env.GOOGLE_ADS_CLIENT_SECRET),
      'Refresh token': !!env.GOOGLE_ADS_REFRESH_TOKEN, 'MCC login ID': env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || '–', 'API version': env.GOOGLE_ADS_API_VERSION,
    },
    linkedin: { 'Access / refresh token': !!(env.LINKEDIN_ACCESS_TOKEN || env.LINKEDIN_REFRESH_TOKEN), 'API version': env.LINKEDIN_API_VERSION },
    ai: { 'Anthropic API key': !!env.ANTHROPIC_API_KEY, Model: env.ANTHROPIC_MODEL },
  };
  const clients = getClients().map(c => ({
    client: publicClient(c),
    platforms: Object.keys(c.platforms).map(p => ({ platform: p, mode: modeFor(c, p), account: c.platforms[p].accountId || c.platforms[p].customerId || '', status: statusFor(c.id)[p] || null })),
  }));
  res.json({ creds, clients, configFile: path.relative(ROOT, configFile()), authEnabled: AUTH });
}));

app.post('/api/settings/test', wrap(async (req, res) => {
  const c = getClient(req.body.client);
  if (!c || !c.platforms[req.body.platform]) return res.status(400).json({ error: 'Unknown client/platform' });
  res.json(await testConnection(c, req.body.platform));
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

/* ============================== STATIC ============================== */

app.use(express.static(path.join(ROOT, 'public'), { index: 'index.html', maxAge: '1h' }));
app.get('*', (req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));

const host = env.HOST || (AUTH ? '0.0.0.0' : '127.0.0.1');
app.listen(env.PORT, host, () => {
  console.log(`ZenX AI dashboard on http://${host === '0.0.0.0' ? 'localhost' : host}:${env.PORT}`);
  console.log(`Clients from ${path.relative(ROOT, configFile())}: ${getClients().map(c => c.name).join(', ')}`);
  if (!AUTH) console.warn('⚠  DASHBOARD_PASSWORD not set – login disabled, listening on localhost only.');
  if (!env.SESSION_SECRET && AUTH) console.warn('⚠  SESSION_SECRET not set – everyone is logged out on restart.');
  if (!env.ANTHROPIC_API_KEY) console.warn('ℹ  ANTHROPIC_API_KEY not set – AI analyst uses rule-based summaries.');
});
