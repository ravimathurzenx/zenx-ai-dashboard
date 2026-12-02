/* ZenX AI – front end (no build step) */
'use strict';

const PAGES = [
  ['overview', 'Overview', '◎'],
  ['performance', 'Performance', '▤'],
  ['alerts', 'Action Center', '◆'],
  ['pacing', 'Budget & Pacing', '◔'],
  ['ai', 'Ask ZenX AI', '✦'],
  ['settings', 'Settings', '⚙'],
];
const PCOLOR = { meta: 'var(--meta)', google: 'var(--google)', linkedin: 'var(--linkedin)' };
const AUTO_REFRESH_MS = 5 * 60 * 1000;

const S = {
  me: null, page: 'overview', client: 'all', preset: 'last7', from: '', to: '',
  platform: 'all', sort: 'spend', sortDir: -1, search: '', expanded: new Set(),
  alertView: 'open', sev: 'all', chat: [], data: null, alertCount: 0, loadSeq: 0,
};

/* ----------------------------- helpers ----------------------------- */
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const client = () => (S.me && S.me.clients.find(c => c.id === S.client)) || null;
const pname = p => (S.me && S.me.platformNames[p]) || p;

function money(n, cur, dp = 0) {
  if (n == null || !isFinite(n)) return '–';
  try {
    return new Intl.NumberFormat(cur === 'INR' ? 'en-IN' : 'en-US', { style: 'currency', currency: cur || 'USD', minimumFractionDigits: dp, maximumFractionDigits: dp }).format(n);
  } catch (e) { return (cur || '') + ' ' + n.toFixed(dp); }
}
const num = (n, cur) => n == null || !isFinite(n) ? '–' : Math.round(n).toLocaleString(cur === 'INR' ? 'en-IN' : 'en-US');
const pct = (x, dp = 1) => x == null || !isFinite(x) ? '–' : (x * 100).toFixed(dp) + '%';
const smartMoney = (n, cur) => money(n, cur, n != null && Math.abs(n) < 100 ? 2 : 0);

// change vs previous; lowerIsBetter flips colour
function delta(cur, prev, lowerIsBetter, neutral) {
  if (cur == null || prev == null || !prev) return '<span class="delta faint">–</span>';
  const d = (cur / prev - 1) * 100;
  if (!isFinite(d)) return '<span class="delta faint">–</span>';
  const good = lowerIsBetter ? d <= 0 : d >= 0;
  const cls = neutral || Math.abs(d) < 0.5 ? 'faint' : good ? 'good' : 'bad';
  return `<span class="delta ${cls}">${d >= 0 ? '▲' : '▼'} ${Math.abs(d).toFixed(1)}%</span>`;
}

function cprStatus(cpr, goals) {
  if (!goals || !goals.cprGoal || cpr == null) return 'none';
  if (cpr <= goals.cprGoal) return 'good';
  if (cpr <= (goals.cprRed || goals.cprGoal * 1.5)) return 'warn';
  return 'bad';
}

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 2600);
}

async function api(path, body) {
  const res = await fetch('/api/' + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  if (res.status === 401) { showLogin(); throw new Error('login'); }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || 'Request failed (' + res.status + ')');
  return j;
}

function rangeQuery() {
  let q = `preset=${encodeURIComponent(S.preset)}`;
  if (S.preset === 'custom') q += `&from=${S.from}&to=${S.to}`;
  return q;
}
const rangeBody = () => ({ client: S.client, preset: S.preset, from: S.from, to: S.to });

// Minimal, safe markdown for AI answers
function md(text) {
  const lines = esc(text).split('\n');
  let html = '', list = false, table = [];
  const inline = l => l.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/(^|\s)_(\S.*?\S|\S)_(?=\s|$|[.,;:])/g, '$1<i>$2</i>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const flushTable = () => {
    if (!table.length) return;
    html += '<div class="scroll"><table>' + table.map((r, i) => '<tr>' + r.map(c => i === 0 ? `<th>${inline(c)}</th>` : `<td>${inline(c)}</td>`).join('') + '</tr>').join('') + '</table></div>';
    table = [];
  };
  lines.forEach(l => {
    if (/^\s*\|/.test(l)) {
      if (list) { html += '</ul>'; list = false; }
      if (!/^\s*\|?\s*:?-{2,}/.test(l)) table.push(l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim()));
      return;
    }
    flushTable();
    const li = l.match(/^\s*(?:[-•*]|\d+[.)])\s+(.*)/);
    if (li) { if (!list) { html += '<ul>'; list = true; } html += `<li>${inline(li[1])}</li>`; return; }
    if (list) { html += '</ul>'; list = false; }
    const h = l.match(/^#{1,4}\s+(.*)/);
    if (h) { html += `<h4>${inline(h[1])}</h4>`; return; }
    if (l.trim()) html += `<p>${inline(l)}</p>`;
  });
  flushTable();
  if (list) html += '</ul>';
  return html;
}

/* ----------------------------- routing ----------------------------- */
function readHash() {
  const [page, qs] = location.hash.replace(/^#\/?/, '').split('?');
  const p = new URLSearchParams(qs || '');
  S.page = PAGES.some(x => x[0] === page) ? page : 'overview';
  S.client = p.get('client') || S.client || 'all';
  S.preset = p.get('preset') || S.preset;
  S.from = p.get('from') || S.from; S.to = p.get('to') || S.to;
  if (S.me && S.client !== 'all' && !S.me.clients.some(c => c.id === S.client)) S.client = 'all';
}
function writeHash() {
  const p = new URLSearchParams({ client: S.client, preset: S.preset });
  if (S.preset === 'custom') { p.set('from', S.from); p.set('to', S.to); }
  const h = `#/${S.page}?${p}`;
  if (location.hash !== h) history.replaceState(null, '', h);
}
function go(page, extra) {
  Object.assign(S, { page }, extra || {});
  document.body.classList.remove('menu-open');
  writeHash(); renderChrome(); load(); window.scrollTo(0, 0);
}

/* ----------------------------- chrome ----------------------------- */
function renderChrome() {
  $('#nav').innerHTML = PAGES.map(([id, label, icon]) =>
    `<button class="${S.page === id ? 'active' : ''}" data-act="nav" data-page="${id}"><span>${icon}</span>${label}${id === 'alerts' && S.alertCount ? `<span class="badge">${S.alertCount}</span>` : ''}</button>`).join('');
  $('#pageTitle').textContent = PAGES.find(p => p[0] === S.page)[1];
  const c = client();
  $('#crumb').textContent = (c ? c.name : 'All clients') + (c && c.sample ? ' · sample data' : '');
  $('#clientSel').innerHTML = `<option value="all">All clients</option>` + S.me.clients.map(c => `<option value="${esc(c.id)}" ${c.id === S.client ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  $('#clientSel').value = S.client;
  $('#presetSel').innerHTML = Object.entries(S.me.presets).map(([k, v]) => `<option value="${k}" ${k === S.preset ? 'selected' : ''}>${v}</option>`).join('');
  $('#customDates').hidden = S.preset !== 'custom';
  const showRange = ['overview', 'performance', 'ai'].includes(S.page);
  $('#presetSel').style.display = showRange ? '' : 'none';
  if (!showRange) $('#customDates').hidden = true;
  $('#who').textContent = S.me.user === 'local' ? 'Local mode' : S.me.user;
  $('#logoutBtn').hidden = !S.me.authEnabled;
}

function setLive(state, text) {
  const l = $('#live'); l.className = 'live ' + (state || '');
  $('#liveText').textContent = text;
}

/* ----------------------------- loading ----------------------------- */
async function load(quiet) {
  const seq = ++S.loadSeq;
  if (!quiet) $('#content').innerHTML = '<div class="card empty skeleton">Loading live data…</div>';
  setLive('loading', 'Updating…');
  try {
    const html = await PAGE_LOADERS[S.page]();
    if (seq !== S.loadSeq) return;
    if (html != null) $('#content').innerHTML = html;
    afterRender();
    const t = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    setLive('', `Updated ${t} · auto-refresh 5 min`);
  } catch (err) {
    if (err.message === 'login' || seq !== S.loadSeq) return;
    $('#content').innerHTML = `<div class="card empty"><p class="bad">Couldn't load: ${esc(err.message)}</p><button data-act="reload">Try again</button></div>`;
    setLive('error', 'Error');
  }
}

function afterRender() {
  const ai = $('#aiSummary');
  if (ai && !ai.dataset.loaded) loadSummary(false);
}

async function refreshAlertCount() {
  try {
    const j = await api('alerts?client=all');
    S.alertCount = j.counts.urgent + j.counts.action;
    renderChrome();
  } catch (_) { /* ignore */ }
}

/* ----------------------------- shared widgets ----------------------------- */
function platformTag(p) { return `<span class="plat"><i style="background:${PCOLOR[p]}"></i>${esc(pname(p))}</span>`; }

function statusPills(status, platforms) {
  return platforms.map(p => {
    const s = status[p];
    if (!s) return '';
    if (!s.ok) return `<span class="pill err" title="${esc(s.error || '')}">${esc(pname(p))}: ${s.mode === 'not_connected' ? 'not connected' : 'error'}</span>`;
    return `<span class="pill ${s.mode === 'sample' ? 'sample' : 'live-p'}">${esc(pname(p))}: ${s.mode === 'sample' ? 'sample' : 'live'}</span>`;
  }).join(' ');
}

function alertCard(a, opts = {}) {
  const cur = a.currency;
  return `<div class="alert ${a.severity}">
    <div class="row"><span class="sev ${a.severity}">${a.severity}</span>${opts.showClient ? `<span class="muted small">${esc(a.clientName)}</span>` : ''}</div>
    <div class="t">${esc(a.title)}</div>
    <div class="w">${esc(a.where)}</div>
    <p>${esc(a.evidence)}</p>
    <p><b>Next:</b> ${esc(a.action)}</p>
    ${opts.buttons === false ? '' : `<div class="btns">
      ${a.resolved ? `<span class="muted small">Resolved${a.resolvedBy ? ' by ' + esc(a.resolvedBy) : ''}</span><button data-act="alert" data-op="reopen" data-id="${a.id}">Reopen</button>` :
      `<button data-act="alert" data-op="track" data-id="${a.id}" ${a.tracked ? 'disabled' : ''}>${a.tracked ? '✓ In tracker' : '+ Add to tracker'}</button>
       <button data-act="alert" data-op="resolve" data-id="${a.id}">Mark resolved</button>`}
    </div>`}
  </div>`;
}
let ALERT_INDEX = {};

function kpiCard(label, value, deltaHtml, sub, cls) {
  return `<div class="card kpi ${cls || ''}"><div class="label">${label}</div><div class="value" title="${esc(String(value).replace(/<[^>]+>/g, ''))}">${value}</div><div class="row"><span class="sub">${sub || ''}</span>${deltaHtml || ''}</div></div>`;
}

function dailyChart(days, cur, label) {
  if (!days.length) return '<div class="empty">No data</div>';
  const W = 720, H = 230, L = 46, R = 46, T = 14, B = 30, iw = W - L - R, ih = H - T - B;
  const maxS = Math.max(1, ...days.map(d => d.spend)), maxR = Math.max(1, ...days.map(d => Math.max(d.results, d.prevResults || 0)));
  const bw = iw / days.length;
  const x = i => L + bw * i + bw / 2;
  const yR = v => T + ih - v / maxR * ih;
  const bars = days.map((d, i) => `<rect x="${L + bw * i + bw * 0.18}" y="${T + ih - d.spend / maxS * ih}" width="${bw * 0.64}" height="${d.spend / maxS * ih}" rx="3" fill="#4a3f7d"><title>${d.date}: ${money(d.spend, cur)} spend</title></rect>`).join('');
  const line = days.map((d, i) => `${x(i)},${yR(d.results)}`).join(' ');
  const prevLine = days.map((d, i) => `${x(i)},${yR(d.prevResults || 0)}`).join(' ');
  const dots = days.map((d, i) => `<circle cx="${x(i)}" cy="${yR(d.results)}" r="3.5" fill="#c7b6ff"><title>${d.date}: ${num(d.results)} ${label}${d.cpr ? ' · ' + money(d.cpr, cur) + ' each' : ''}</title></circle>`).join('');
  const step = Math.ceil(days.length / 8);
  const labels = days.map((d, i) => i % step === 0 || i === days.length - 1 ? `<text x="${x(i)}" y="${H - 8}" fill="#8b8ea8" font-size="11" text-anchor="middle">${d.date.slice(5)}</text>` : '').join('');
  const grid = [0, .5, 1].map(f => `<line x1="${L}" x2="${W - R}" y1="${T + ih - f * ih}" y2="${T + ih - f * ih}" stroke="#2c2e40"/>
    <text x="${L - 6}" y="${T + ih - f * ih + 4}" fill="#8b8ea8" font-size="10" text-anchor="end">${compact(maxS * f, cur)}</text>
    <text x="${W - R + 6}" y="${T + ih - f * ih + 4}" fill="#8b8ea8" font-size="10">${Math.round(maxR * f)}</text>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily spend and ${esc(label)}">${grid}${bars}
    <polyline points="${prevLine}" fill="none" stroke="#7d7f99" stroke-width="1.5" stroke-dasharray="4 4"/>
    <polyline points="${line}" fill="none" stroke="#c7b6ff" stroke-width="2.5"/>${dots}${labels}</svg>
    <div class="legend"><span><i style="background:#4a3f7d"></i>Spend (left axis)</span><span><i style="background:#c7b6ff"></i>${esc(label)} (right axis)</span><span><i style="background:#7d7f99"></i>Previous period</span></div>`;
}
function compact(n, cur) {
  const sym = money(0, cur).replace(/[\d.,\s]/g, '');
  if (n >= 1e7 && cur === 'INR') return sym + (n / 1e7).toFixed(1) + 'Cr';
  if (n >= 1e5 && cur === 'INR') return sym + (n / 1e5).toFixed(1) + 'L';
  if (n >= 1e6) return sym + (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return sym + (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k';
  return sym + Math.round(n);
}

function paceBar(p) {
  if (!p.budget) return '<span class="muted small">No budget set</span>';
  const used = Math.min(1, p.used || 0), cls = p.status === 'over' ? 'over' : p.status === 'under' ? 'under' : 'ok';
  return `<div class="bar" title="${pct(p.used, 0)} of budget used · ${pct(p.monthElapsed, 0)} of month gone"><i class="${cls}" style="width:${used * 100}%"></i><b style="left:${Math.min(100, p.monthElapsed * 100)}%"></b></div>`;
}
const PACE_LABEL = { over: '<span class="bad">Over-pacing</span>', under: '<span class="warn">Under-pacing</span>', on_track: '<span class="good">On track</span>', no_budget: '<span class="faint">No budget</span>' };

/* ----------------------------- pages ----------------------------- */
const PAGE_LOADERS = {
  async overview() {
    const d = await api(`overview?client=${encodeURIComponent(S.client)}&${rangeQuery()}`);
    S.data = d;
    return d.scope === 'all' ? overviewAll(d) : overviewClient(d);
  },

  async performance() {
    if (S.client === 'all') return pickClient('Performance is shown per client.');
    const d = await api(`performance?client=${encodeURIComponent(S.client)}&${rangeQuery()}&platform=${S.platform}`);
    S.data = d;
    return performanceView(d);
  },

  async alerts() {
    const d = await api(`alerts?client=${encodeURIComponent(S.client)}`);
    S.data = d;
    S.alertCount = d.counts.urgent + d.counts.action;
    renderChrome();
    return alertsView(d);
  },

  async pacing() {
    const d = await api(`pacing?client=${encodeURIComponent(S.client)}`);
    return pacingView(d);
  },

  async ai() { return aiView(); },

  async settings() {
    const d = await api('settings');
    return settingsView(d);
  },
};

function pickClient(msg) {
  return `<div class="card empty"><p>${esc(msg)} Choose a client:</p><div class="toolbar" style="justify-content:center">${S.me.clients.map(c => `<button data-act="client" data-id="${esc(c.id)}">${esc(c.name)}</button>`).join('')}</div></div>`;
}

/* ---------- Overview: all clients ---------- */
function overviewAll(d) {
  const off = d.clients.filter(c => cprStatus(c.kpis.cpr, c.client.goals) === 'bad').length;
  const urgent = d.clients.reduce((s, c) => s + c.alertCounts.urgent, 0);
  const overPace = d.clients.filter(c => c.pacing.status === 'over').length;
  const rows = d.clients.map(c => {
    const cur = c.client.currency, st = cprStatus(c.kpis.cpr, c.client.goals);
    return `<tr class="clickable" data-act="client" data-id="${esc(c.client.id)}">
      <td><b>${esc(c.client.name)}</b><div class="small muted">${c.client.platforms.map(platformTag).join(' &nbsp;')}</div></td>
      <td>${money(c.kpis.spend, cur)}<div>${delta(c.kpis.spend, c.prev.spend, false, true)}</div></td>
      <td>${num(c.kpis.results, cur)} <span class="muted small">${esc(c.client.resultLabel)}</span><div>${delta(c.kpis.results, c.prev.results)}</div></td>
      <td><span class="dot ${st}"></span> ${smartMoney(c.kpis.cpr, cur)}<div class="small muted">goal ${smartMoney(c.client.goals.cprGoal, cur)}</div></td>
      <td>${smartMoney(c.kpis.cpv, cur)}<div>${delta(c.kpis.cpv, c.prev.cpv, true)}</div></td>
      <td>${pct(c.kpis.cvr)}<div>${delta(c.kpis.cvr, c.prev.cvr)}</div></td>
      <td style="min-width:150px">${paceBar(c.pacing)}<div class="small">${PACE_LABEL[c.pacing.status]}${c.pacing.budget ? ' · ' + pct(c.pacing.used, 0) : ''}</div></td>
      <td>${c.alertCounts.urgent ? `<span class="bad">${c.alertCounts.urgent} urgent</span><br>` : ''}<span class="muted small">${c.alertCounts.total} open</span></td>
    </tr>`;
  }).join('');
  const label = d.clients[0] ? d.clients[0].range.label : '';
  return `
    <div class="grid kpis" style="grid-template-columns:repeat(4,minmax(0,1fr))">
      ${kpiCard('Clients', d.clients.length, '', label)}
      ${kpiCard('Above red line', `<span class="${off ? 'bad' : 'good'}">${off}</span>`, '', 'cost per result vs goal')}
      ${kpiCard('Urgent alerts', `<span class="${urgent ? 'bad' : 'good'}">${urgent}</span>`, '', '<button class="link" data-act="nav" data-page="alerts">Open Action Center →</button>')}
      ${kpiCard('Over-pacing', `<span class="${overPace ? 'warn' : 'good'}">${overPace}</span>`, '', 'monthly budget')}
    </div>
    <div class="card" style="margin-bottom:14px">
      <div class="row"><h2>Client scoreboard · ${esc(label)}</h2><span class="muted small">Click a client to drill in · each client in its own currency</span></div>
      <div class="scroll"><table>
        <thead><tr><th>Client</th><th>Spend</th><th>Results</th><th>Cost / result</th><th>Cost / visit</th><th>Visit → result</th><th>Month pacing</th><th>Alerts</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
    </div>
    <div class="card ai-box"><div class="row"><h2>✦ ZenX AI · Agency summary</h2><button class="link small" data-act="aiRegen">Regenerate</button></div><div id="aiSummary" class="ai-text"><p class="skeleton">Analysing all clients…</p></div></div>`;
}

/* ---------- Overview: one client ---------- */
function overviewClient(d) {
  const c = d.client, cur = c.currency, k = d.kpis, p = d.prev, g = c.goals;
  const st = cprStatus(k.cpr, g);
  const notice = Object.values(d.status).some(s => !s.ok)
    ? `<div class="notice">Some platforms didn't load: ${statusPills(d.status, c.platforms)} – see <button class="link" data-act="nav" data-page="settings">Settings</button>.</div>` : '';
  const goalLine = g.cprGoal ? `goal ${smartMoney(g.cprGoal, cur)}${g.cprRed ? ' · red ' + smartMoney(g.cprRed, cur) : ''}` : 'no goal set';
  const plats = d.platforms.map(x => {
    const share = k.spend ? x.kpis.spend / k.spend : 0, s = cprStatus(x.kpis.cpr, g);
    return `<div class="split"><div>${platformTag(x.platform)}</div>
      <div><div class="bar"><i style="width:${share * 100}%;background:${PCOLOR[x.platform]}"></i></div>
      <div class="small muted" style="margin-top:4px">${money(x.kpis.spend, cur)} · ${num(x.kpis.results)} ${esc(c.resultLabel)} · ${smartMoney(x.kpis.cpv, cur)}/visit · ${pct(x.kpis.cvr)} conv.</div></div>
      <div style="text-align:right"><span class="dot ${s}"></span> ${smartMoney(x.kpis.cpr, cur)}<div>${delta(x.kpis.cpr, x.prev.cpr, true)}</div></div></div>`;
  }).join('');
  ALERT_INDEX = {}; d.alerts.forEach(a => { ALERT_INDEX[a.id] = a; });
  const tp = d.pacing.total;
  return `${notice}
    <div class="row" style="margin-bottom:12px"><div>${statusPills(d.status, c.platforms)}</div><span class="muted small">${esc(d.range.label)}: ${d.range.from} → ${d.range.to} · vs ${d.range.prevFrom} → ${d.range.prevTo}</span></div>
    <div class="grid kpis">
      ${kpiCard('Spend', money(k.spend, cur), delta(k.spend, p.spend, false, true), 'prev ' + money(p.spend, cur))}
      ${kpiCard(esc(c.resultLabel[0].toUpperCase() + c.resultLabel.slice(1)), num(k.results), delta(k.results, p.results), 'prev ' + num(p.results))}
      ${kpiCard('Cost per ' + esc(c.resultUnit), `<span class="dot ${st}"></span> ${smartMoney(k.cpr, cur)}`, delta(k.cpr, p.cpr, true), goalLine, 'goal-' + st)}
      ${kpiCard('Cost per visit', smartMoney(k.cpv, cur), delta(k.cpv, p.cpv, true), g.maxCostPerVisit ? 'aim ≤ ' + smartMoney(g.maxCostPerVisit, cur) : 'LPV on Meta, clicks elsewhere')}
      ${kpiCard('Visit → ' + esc(c.resultUnit), pct(k.cvr), delta(k.cvr, p.cvr), g.targetConvRate ? 'aim ' + pct(g.targetConvRate, 0) + (k.cvr ? ' · 1 in ' + Math.round(1 / k.cvr) : '') : '')}
      ${kpiCard('CTR', pct(k.ctr, 2), delta(k.ctr, p.ctr), num(k.clicks, cur) + ' clicks')}
    </div>
    <div class="grid two">
      <div class="card"><h2>Daily spend & ${esc(c.resultLabel)}</h2>${dailyChart(d.days, cur, c.resultLabel)}</div>
      <div class="card ai-box"><div class="row"><h2>✦ ZenX AI summary</h2><button class="link small" data-act="aiRegen">Regenerate</button></div><div id="aiSummary" class="ai-text"><p class="skeleton">Analysing ${esc(c.name)}…</p></div>
        <div style="margin-top:12px"><button data-act="nav" data-page="ai">Ask a follow-up →</button></div></div>
    </div>
    <div class="grid two">
      <div class="card"><div class="row"><h2>Needs attention</h2><span class="pill">${d.alertCounts.total} open</span></div>
        ${d.alerts.length ? d.alerts.map(a => alertCard(a)).join('') : '<p class="good">✓ Nothing needs attention right now.</p>'}
        ${d.alertCounts.total > d.alerts.length ? `<button data-act="nav" data-page="alerts">View all ${d.alertCounts.total} →</button>` : ''}</div>
      <div>
        <div class="card" style="margin-bottom:14px"><h2>By platform</h2>${plats}<button class="link small" data-act="nav" data-page="performance">Campaign → ad set → ad breakdown →</button></div>
        ${targetsCard(c)}
        <div class="card"><div class="row"><h2>Month pacing</h2>${PACE_LABEL[tp.status]}</div>
          ${paceBar(tp)}
          <p class="small muted">${money(tp.spend, cur)} spent${tp.budget ? ' of ' + money(tp.budget, cur) + ' (' + pct(tp.used, 0) + ')' : ''} · ${pct(tp.monthElapsed, 0)} of month gone · projected ${money(tp.projected, cur)}</p>
          <button class="link small" data-act="nav" data-page="pacing">Pacing by platform →</button></div>
      </div>
    </div>`;
}

/* ---------- Goals & budget (editable; saved on the server for the whole team) ---------- */
function targetsCard(c) {
  const cur = c.currency, cg = c.configGoals || {}, cb = c.configBudgets || {};
  const box = (name, label, value, fallback) => `<label class="tgt"><span>${label}</span>
    <input type="number" inputmode="decimal" min="0" step="any" name="${name}" value="${value == null ? '' : esc(value)}" placeholder="${fallback == null ? 'not set' : 'default ' + esc(fallback)}"></label>`;
  const upd = c.targetsUpdated;
  return `<div class="card" style="margin-bottom:14px"><div class="row"><h2>Goals &amp; budget</h2><span class="muted small">${esc(cur)}</span></div>
    <form id="targetsForm" data-client="${esc(c.id)}" class="tgt-grid">
      ${box('goals.cprGoal', 'Cost per ' + esc(c.resultUnit) + ' goal', c.goals.cprGoal, cg.cprGoal)}
      ${box('goals.cprRed', 'Red line (pause above)', c.goals.cprRed, cg.cprRed)}
      ${c.platforms.map(p => box('budgets.' + p, 'Monthly ' + esc(pname(p)) + ' budget', c.budgets[p], cb[p])).join('')}
      ${c.platforms.length > 1 ? box('budgets.monthly', 'Total monthly budget (blank = sum)', c.budgets.monthly, cb.monthly) : ''}
      <div class="tgt-foot"><button class="primary" type="submit">Save</button>
        <span class="small faint">${upd ? 'Last changed' + (upd.by ? ' by ' + esc(upd.by) : '') + ' · ' + new Date(upd.at).toLocaleString() : 'Alerts, pacing and the AI summary use these values.'}</span></div>
    </form></div>`;
}

async function saveTargets(form) {
  const body = { goals: {}, budgets: {} };
  form.querySelectorAll('input[name]').forEach(i => { const [grp, k] = i.name.split('.'); body[grp][k] = i.value.trim() === '' ? null : Number(i.value); });
  const btn = form.querySelector('button'); btn.disabled = true;
  try {
    const j = await api('targets/' + encodeURIComponent(form.dataset.client), body);
    const i = S.me.clients.findIndex(x => x.id === j.client.id);
    if (i >= 0) S.me.clients[i] = j.client;
    toast('Goals & budget saved');
    load(true); refreshAlertCount();
  } catch (err) { toast(err.message); btn.disabled = false; }
}

/* ---------- Performance (campaign → ad set → ad) ---------- */
const COLS = [
  ['spend', 'Spend', (m, c) => money(m.spend, c), false],
  ['impressions', 'Impr.', (m, c) => num(m.impressions, c), false],
  ['clicks', 'Clicks', (m, c) => num(m.clicks, c), false],
  ['ctr', 'CTR', m => pct(m.ctr, 2), false],
  ['visits', 'Visits', (m, c) => num(m.visits, c), false],
  ['cpv', 'Cost/visit', (m, c) => smartMoney(m.cpv, c), true],
  ['results', 'Results', m => num(m.results), false],
  ['cvr', 'Conv. rate', m => pct(m.cvr), false],
  ['cpr', 'Cost/result', (m, c) => smartMoney(m.cpr, c), true],
];

function performanceView(d) {
  const c = d.client, cur = c.currency;
  const q = S.search.trim().toLowerCase();
  const sortVal = n => { const v = n.m[S.sort]; return v == null ? (S.sortDir < 0 ? -Infinity : Infinity) : v; };
  const sortNodes = list => list.slice().sort((a, b) => (sortVal(a) - sortVal(b)) * S.sortDir);
  const matches = n => !q || n.name.toLowerCase().includes(q) || (n.children || []).some(matches);
  const levels = S.me.levelNames;
  const rows = [];
  const walk = (nodes) => sortNodes(nodes).filter(matches).forEach(n => {
    const open = S.expanded.has(n.id) || (q && n.children);
    const st = cprStatus(n.m.cpr, c.goals);
    const levelName = levels[n.platform][['campaign', 'adset', 'ad'].indexOf(n.level)];
    rows.push(`<tr class="lvl-${n.level} ${n.children ? 'clickable' : ''}" ${n.children ? `data-act="toggle" data-id="${esc(n.id)}"` : ''}>
      <td class="name" title="${esc(levelName + ': ' + n.name)}">${n.children ? `<span class="caret">${open ? '▾' : '▸'}</span>` : ''}${n.level === 'campaign' ? platformTag(n.platform) + ' &nbsp;' : ''}${esc(n.name)}</td>
      ${COLS.map(([k, , f, lower]) => `<td>${k === 'cpr' && n.m.cpr != null ? `<span class="dot ${st}"></span> ` : ''}${f(n.m, cur)}${['results', 'cpr'].includes(k) && n.prev ? `<span class="ch">${delta(n.m[k], n.prev[k], lower)}</span>` : ''}</td>`).join('')}
      <td>${n.freq ? `<span class="${n.freq > 1.6 ? 'warn' : ''}">${n.freq.toFixed(2)}</span>` : '<span class="faint">–</span>'}</td>
    </tr>`);
    if (open && n.children) walk(n.children);
  });
  walk(d.campaigns);
  const tabs = ['all', ...c.platforms].map(p => `<button class="chip ${S.platform === p ? 'on' : ''}" data-act="platform" data-p="${p}">${p === 'all' ? 'All platforms' : esc(pname(p))}</button>`).join('');
  return `
    <div class="toolbar">${tabs}<span class="sp"></span>
      <input id="perfSearch" placeholder="Search campaign, ad set or ad" value="${esc(S.search)}" style="min-width:220px">
      <button data-act="expandAll">Expand all</button><button data-act="collapseAll">Collapse</button><button data-act="csv">↓ CSV</button></div>
    <div class="card">
      <div class="row"><h2>Campaign → ad set / ad group → ad · ${esc(d.range.label)}</h2><span class="muted small">▲▼ vs previous period · click a heading to sort · Freq = Meta 7-day</span></div>
      <div class="scroll"><table class="tree">
        <thead><tr><th>Name</th>${COLS.map(([k, label]) => `<th class="sortable" data-act="sort" data-k="${k}">${label}${S.sort === k ? (S.sortDir < 0 ? ' ↓' : ' ↑') : ''}</th>`).join('')}<th>Freq</th></tr></thead>
        <tbody>${rows.join('') || `<tr><td colspan="${COLS.length + 2}" class="empty">No delivery in this period.</td></tr>`}
        <tr class="total"><td>Total</td>${COLS.map(([k, , f]) => `<td>${f(d.totals, cur)}</td>`).join('')}<td></td></tr></tbody>
      </table></div>
    </div>`;
}

function exportCsv() {
  const d = S.data; if (!d || !d.campaigns) return;
  const cur = d.client.currency;
  const head = ['Platform', 'Campaign', 'Ad set / group', 'Ad', 'Level', 'Spend (' + cur + ')', 'Impressions', 'Clicks', 'CTR', 'Visits', 'Cost per visit', 'Results', 'Conv. rate', 'Cost per result', 'Frequency (7d)'];
  const out = [head];
  const line = (n, path) => {
    const m = n.m;
    out.push([pname(n.platform), path[0] || '', path[1] || '', path[2] || '', n.level, m.spend, m.impressions, m.clicks, m.ctr, m.visits, m.cpv, m.results, m.cvr, m.cpr, n.freq || '']);
    (n.children || []).forEach(ch => line(ch, path.concat(ch.name)));
  };
  d.campaigns.forEach(cn => line(cn, [cn.name]));
  const csv = out.map(r => r.map(v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
  a.download = `${d.client.name.replace(/[^\w-]+/g, '_')}_${d.range.from}_${d.range.to}.csv`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------- Action Center ---------- */
function alertsView(d) {
  ALERT_INDEX = {}; d.alerts.forEach(a => { ALERT_INDEX[a.id] = a; });
  const showClient = S.client === 'all';
  let list = d.alerts.filter(a => S.alertView === 'resolved' ? a.resolved : !a.resolved);
  if (S.sev !== 'all') list = list.filter(a => a.severity === S.sev);
  const cnt = d.counts;
  const chips = [['all', `All (${cnt.total})`], ['urgent', `Urgent (${cnt.urgent})`], ['action', `Action (${cnt.action})`], ['opportunity', `Opportunity (${cnt.opportunity})`], ['watch', `Watch (${cnt.watch})`]]
    .map(([k, l]) => `<button class="chip ${S.sev === k ? 'on' : ''}" data-act="sev" data-k="${k}">${l}</button>`).join('');
  const tracker = d.tracker.slice(0, 40).map(t => `<div class="alert ${t.severity || 'action'}">
      <div class="row"><span class="t">${esc(t.title)}</span>
      <select data-act-change="tracker" data-id="${esc(t.id)}">${['In progress', 'Blocked', 'Done'].map(s => `<option ${s === t.status ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
      <div class="w">${showClient ? esc(t.clientName) + ' · ' : ''}${esc(t.where)}</div><p class="small">${esc(t.action)}</p>
      <div class="small faint">Added by ${esc(t.by)} · ${new Date(t.createdAt).toLocaleDateString()}</div></div>`).join('');
  return `
    <div class="toolbar">
      <button class="chip ${S.alertView === 'open' ? 'on' : ''}" data-act="aview" data-k="open">Open</button>
      <button class="chip ${S.alertView === 'resolved' ? 'on' : ''}" data-act="aview" data-k="resolved">Resolved</button>
      <span style="width:12px"></span>${chips}</div>
    <div class="grid two">
      <div class="card"><div class="row"><h2>${S.alertView === 'open' ? 'Open alerts' : 'Resolved (last 7 days)'}</h2><span class="muted small">Same rules as the Slack alerts · checks live data</span></div>
        ${list.length ? list.map(a => alertCard(a, { showClient })).join('') : '<p class="good">✓ No alerts in this view.</p>'}</div>
      <div class="card"><h2>Growth tracker</h2><p class="muted small">Actions the team is working on. Resolving an alert marks its task done.</p>
        ${tracker || '<p class="muted">Nothing tracked yet – use “Add to tracker” on an alert.</p>'}</div>
    </div>`;
}

/* ---------- Pacing ---------- */
function pacingView(d) {
  return d.clients.map(x => {
    const cur = x.client.currency;
    const rows = [x.total, ...x.platforms].map(p => `<tr class="${p.key === 'total' ? 'total' : ''}">
      <td>${p.key === 'total' ? 'All platforms' : platformTag(p.key)}</td>
      <td>${p.budget ? money(p.budget, cur) : '<span class="faint">–</span>'}</td>
      <td>${money(p.spend, cur)}</td>
      <td style="min-width:160px">${paceBar(p)}<div class="small muted">${p.budget ? pct(p.used, 0) + ' used' : ''}</div></td>
      <td>${money(p.projected, cur)}</td>
      <td>${money(p.dailyAvg, cur)}</td>
      <td>${p.budget ? money(p.dailyNeeded, cur) : '–'}</td>
      <td>${PACE_LABEL[p.status]}${x.daysElapsed < 3 && p.budget ? '<div class="small faint">early in month</div>' : ''}</td></tr>`).join('');
    return `<div class="card" style="margin-bottom:14px">
      <div class="row"><h2>${esc(x.client.name)} · ${x.month}</h2><span class="muted small">Day ${x.daysElapsed.toFixed(1)} of ${x.daysInMonth} (${pct(x.daysElapsed / x.daysInMonth, 0)} of month) · white line = where spend should be</span></div>
      <div class="scroll"><table><thead><tr><th>Platform</th><th>Monthly budget</th><th>Spent (MTD)</th><th>Used</th><th>Projected month</th><th>Avg / day</th><th>Needed / day</th><th>Status</th></tr></thead>
      <tbody>${rows}</tbody></table></div></div>`;
  }).join('') + '<p class="muted small">Budgets come from config/clients.json (budgets.monthly and per platform). Projection = spend so far ÷ days elapsed × days in month.</p>';
}

/* ---------- Ask AI ---------- */
function aiView() {
  const c = client();
  const scope = c ? `${c.name} · ${S.me.presets[S.preset]}` : `All clients · ${S.me.presets[S.preset]}`;
  const sugg = c
    ? ['Why did cost per ' + c.resultUnit + ' change vs last period?', 'Which ads should we pause or refresh?', 'Where should we move budget to hit the goal?', 'Is the problem traffic cost or conversion rate?', 'Write a client-ready summary of this period']
    : ['Which clients need attention today and why?', 'Which clients are off track on goal or pacing?', 'Summarise the agency week in 5 bullets'];
  return `
    ${S.me.aiEnabled ? '' : '<div class="notice">AI is in rule-based mode. Add ANTHROPIC_API_KEY to the server .env to switch on the Claude analyst.</div>'}
    <div class="card">
      <div class="row"><h2>✦ Ask ZenX AI</h2><span class="pill">${esc(scope)}</span></div>
      <p class="muted small">Answers use the live dashboard data for the client and date range selected above. It recommends – it never changes anything in the ad accounts.</p>
      <div class="toolbar">${sugg.map(s => `<button class="chip" data-act="askSugg">${esc(s)}</button>`).join('')}</div>
      <div class="chat" id="chat">${S.chat.map(m => `<div class="msg ${m.role}">${m.role === 'assistant' ? `<div class="ai-text">${md(m.content)}</div>` : esc(m.content)}</div>`).join('')}</div>
      <form class="ask-row" id="askForm"><input id="askIn" placeholder="Ask about performance, creatives, budget, tracking…" autocomplete="off"><button class="primary" type="submit">Ask</button></form>
      ${S.chat.length ? '<p><button class="link small" data-act="clearChat">Clear conversation</button></p>' : ''}
    </div>`;
}

async function ask(question) {
  question = question.trim();
  if (!question) return;
  const history = S.chat.slice();
  S.chat.push({ role: 'user', content: question }, { role: 'assistant', content: '_Thinking…_', pending: true });
  $('#content').innerHTML = aiView();
  $('#chat').lastElementChild.scrollIntoView({ block: 'nearest' });
  try {
    const j = await api('ai/ask', Object.assign(rangeBody(), { question, history: history.filter(m => !m.pending) }));
    S.chat[S.chat.length - 1] = { role: 'assistant', content: j.text };
  } catch (err) {
    S.chat[S.chat.length - 1] = { role: 'assistant', content: 'Sorry – ' + err.message };
  }
  if (S.page === 'ai') { $('#content').innerHTML = aiView(); $('#askIn').focus(); }
}

async function loadSummary(force) {
  const el = $('#aiSummary'); if (!el) return;
  el.dataset.loaded = '1';
  if (force) el.innerHTML = '<p class="skeleton">Regenerating…</p>';
  try {
    const j = await api('ai/summary', Object.assign(rangeBody(), { force: !!force }));
    const target = $('#aiSummary');
    if (target) target.innerHTML = md(j.text) + `<p class="small faint">${j.ai ? 'Generated by Claude' : 'Rule-based'} · ${new Date(j.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</p>`;
  } catch (err) {
    const target = $('#aiSummary');
    if (target && err.message !== 'login') target.innerHTML = `<p class="bad">AI summary unavailable: ${esc(err.message)}</p>`;
  }
}

/* ---------- Settings ---------- */
function settingsView(d) {
  const cred = (name, obj) => `<div class="card"><h3>${name}</h3>${Object.entries(obj).map(([k, v]) =>
    `<div class="row small" style="margin:6px 0"><span class="muted">${esc(k)}</span><span>${v === true ? '<span class="good">✓ set</span>' : v === false ? '<span class="bad">✗ missing</span>' : esc(v)}</span></div>`).join('')}</div>`;
  const rows = d.clients.map(x => x.platforms.map((p, i) => `<tr>
      <td>${i === 0 ? `<b>${esc(x.client.name)}</b>` : ''}</td><td>${platformTag(p.platform)}</td><td>${esc(p.account)}</td>
      <td>${p.mode === 'sample' ? '<span class="pill sample">sample</span>' : p.mode === 'live' ? '<span class="pill live-p">live</span>' : '<span class="pill err">not connected</span>'}</td>
      <td style="white-space:normal;max-width:380px" class="small">${p.status ? (p.status.ok ? '<span class="good">OK</span>' : '<span class="bad">' + esc(p.status.error) + '</span>') : '<span class="faint">not loaded yet</span>'}</td>
      <td><button data-act="test" data-c="${esc(x.client.id)}" data-p="${p.platform}">Test</button> <span class="small" id="test-${esc(x.client.id)}-${p.platform}"></span></td></tr>`).join('')).join('');
  return `
    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(230px,1fr))">
      ${cred('Meta', d.creds.meta)}${cred('Google Ads', d.creds.google)}${cred('LinkedIn', d.creds.linkedin)}${cred('ZenX AI (Claude)', d.creds.ai)}
    </div>
    <div class="card"><div class="row"><h2>Client connections</h2><span class="muted small">Clients, goals and budgets: ${esc(d.configFile)}</span></div>
      <div class="scroll"><table><thead><tr><th>Client</th><th>Platform</th><th>Account</th><th>Mode</th><th>Last status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="muted small">Credentials live in the server's .env file (never in the browser). Edit clients.json and restart the server to add clients. Goals and budgets can be changed on each client's Overview.</p></div>`;
}

/* ----------------------------- events ----------------------------- */
const ACTIONS = {
  nav: el => go(el.dataset.page),
  client: el => go(S.page === 'overview' || S.page === 'performance' ? S.page : 'overview', { client: el.dataset.id, platform: 'all', expanded: new Set() }),
  menu: () => document.body.classList.toggle('menu-open'),
  reload: () => load(),
  refresh: async () => { setLive('loading', 'Fetching from platforms…'); await api('refresh', {}); toast('Pulling fresh data from the ad platforms'); load(true); refreshAlertCount(); },
  applyDates: () => {
    S.from = $('#fromIn').value; S.to = $('#toIn').value;
    if (!S.from || !S.to || S.from > S.to) return toast('Pick a valid date range');
    writeHash(); load();
  },
  toggle: el => { const id = el.dataset.id; S.expanded.has(id) ? S.expanded.delete(id) : S.expanded.add(id); $('#content').innerHTML = performanceView(S.data); },
  expandAll: () => { const add = n => { if (n.children) { S.expanded.add(n.id); n.children.forEach(add); } }; S.data.campaigns.forEach(add); $('#content').innerHTML = performanceView(S.data); },
  collapseAll: () => { S.expanded.clear(); $('#content').innerHTML = performanceView(S.data); },
  sort: el => { const k = el.dataset.k; if (S.sort === k) S.sortDir *= -1; else { S.sort = k; S.sortDir = ['cpr', 'cpv'].includes(k) ? 1 : -1; } $('#content').innerHTML = performanceView(S.data); },
  platform: el => { S.platform = el.dataset.p; load(); },
  csv: exportCsv,
  sev: el => { S.sev = el.dataset.k; $('#content').innerHTML = alertsView(S.data); },
  aview: el => { S.alertView = el.dataset.k; $('#content').innerHTML = alertsView(S.data); },
  alert: async el => {
    const a = ALERT_INDEX[el.dataset.id];
    el.disabled = true;
    try {
      await api(`alerts/${el.dataset.id}/${el.dataset.op}`, { alert: a });
      toast({ resolve: 'Marked resolved', track: 'Added to growth tracker', reopen: 'Reopened' }[el.dataset.op]);
      load(true); refreshAlertCount();
    } catch (err) { el.disabled = false; toast(err.message); }
  },
  aiRegen: () => loadSummary(true),
  askSugg: el => ask(el.textContent),
  clearChat: () => { S.chat = []; $('#content').innerHTML = aiView(); },
  test: async el => {
    const out = document.getElementById(`test-${el.dataset.c}-${el.dataset.p}`);
    out.textContent = 'Testing…';
    try { const j = await api('settings/test', { client: el.dataset.c, platform: el.dataset.p }); out.innerHTML = `<span class="${j.ok ? 'good' : 'bad'}">${esc(j.message)}</span>`; }
    catch (err) { out.innerHTML = `<span class="bad">${esc(err.message)}</span>`; }
  },
  logout: async () => { await api('logout', {}); location.reload(); },
};

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el || el.tagName === 'SELECT') return;
  e.preventDefault();
  const fn = ACTIONS[el.dataset.act];
  if (fn) fn(el, e);
});
document.addEventListener('change', e => {
  const el = e.target;
  if (el.id === 'clientSel') { S.client = el.value; S.platform = 'all'; S.expanded = new Set(); S.chat = []; writeHash(); renderChrome(); load(); }
  else if (el.id === 'presetSel') {
    S.preset = el.value;
    if (S.preset === 'custom') {
      const t = new Date(); const y = new Date(t - 864e5);
      $('#toIn').value = S.to || y.toISOString().slice(0, 10);
      $('#fromIn').value = S.from || new Date(t - 7 * 864e5).toISOString().slice(0, 10);
      $('#customDates').hidden = false;
      return;
    }
    writeHash(); renderChrome(); load();
  } else if (el.dataset.actChange === 'tracker') {
    api(`tracker/${el.dataset.id}`, { status: el.value }).then(() => toast('Tracker updated')).catch(err => toast(err.message));
  }
});
document.addEventListener('input', e => {
  if (e.target.id === 'perfSearch') {
    S.search = e.target.value;
    clearTimeout(ACTIONS.st);
    ACTIONS.st = setTimeout(() => {
      const pos = e.target.selectionStart;
      $('#content').innerHTML = performanceView(S.data);
      const inp = $('#perfSearch'); inp.focus(); inp.setSelectionRange(pos, pos);
    }, 200);
  }
});
document.addEventListener('submit', e => {
  if (e.target.id === 'askForm') { e.preventDefault(); const v = $('#askIn').value; ask(v); }
  if (e.target.id === 'loginForm') { e.preventDefault(); doLogin(); }
  if (e.target.id === 'targetsForm') { e.preventDefault(); saveTargets(e.target); }
});
window.addEventListener('hashchange', () => { readHash(); renderChrome(); load(); });

/* ----------------------------- login & boot ----------------------------- */
function showLogin() { $('#login').hidden = false; setTimeout(() => $('#loginPass').focus(), 50); }
async function doLogin() {
  $('#loginErr').textContent = '';
  try {
    const res = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: $('#loginName').value, password: $('#loginPass').value }) });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || 'Login failed');
    $('#login').hidden = true;
    boot();
  } catch (err) { $('#loginErr').textContent = err.message; }
}

async function boot() {
  try { S.me = await api('me'); } catch (err) { if (err.message !== 'login') $('#content').innerHTML = `<div class="card empty bad">${esc(err.message)}</div>`; return; }
  readHash(); writeHash(); renderChrome(); load(); refreshAlertCount();
  clearInterval(boot.timer);
  boot.timer = setInterval(() => {
    if (document.hidden) return;
    if (['overview', 'performance', 'alerts', 'pacing'].includes(S.page)) load(true);
    refreshAlertCount();
  }, AUTO_REFRESH_MS);
}
boot();
