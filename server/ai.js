// ZenX AI analyst – Claude answers questions using the live dashboard data as context

const { env, getClients } = require('./config');
const { getRows } = require('./data');
const { computeAlerts, computePacing, PLATFORM_NAME } = require('./rules');
const { agg, groupBy, round, httpJson, money, pct } = require('./util');
const state = require('./state');

const SYSTEM = `You are ZenX AI, a senior performance-marketing analyst at ZenX Media (a digital agency).
You analyse Meta, Google Ads and LinkedIn Ads data for the agency's internal team.

Rules:
- Use ONLY the JSON data provided. Never invent numbers. If the data can't answer the question, say what is missing.
- Money is in the client's currency (given). Round sensibly. Use the client's goal (cprGoal = target cost per result).
- Key metrics: cpr = cost per result, cpv = cost per visit (landing-page view on Meta, click elsewhere),
  cvr = visit→result rate, ctr = click-through rate. Cost per result = cost per visit ÷ conversion rate,
  so always say whether a change is driven by traffic cost (cpv) or conversion rate (cvr) or volume.
- Separate what the data shows from your hypotheses. Correlation is not causation.
- Recommend specific actions (pause / scale / refresh creative / fix landing page / check tracking) with the numbers behind them.
- You cannot make changes in any ad account – only recommend.
- Be concise and scannable: short paragraphs or bullet points, bold the key numbers. No tables wider than 5 columns.`;

function kpi(t) {
  const r = round(t);
  return { spend: r.spend, results: r.results, cpr: r.cpr, visits: r.visits, cpv: r.cpv, cvr: r.cvr, clicks: r.clicks, ctr: r.ctr, impressions: r.impressions, revenue: r.revenue || undefined, roas: r.roas || undefined };
}

async function clientContext(client, range) {
  const [cur, prev, alerts, pacing] = await Promise.all([
    getRows(client, range.from, range.to), getRows(client, range.prevFrom, range.prevTo),
    computeAlerts(client), computePacing(client),
  ]);
  const top = (rows, keyFn, nameFn, n) => [...groupBy(rows, keyFn).values()]
    .map(rs => Object.assign({ name: nameFn(rs[0]) }, kpi(agg(rs)))).sort((a, b) => b.spend - a.spend).slice(0, n);
  const daily = [...groupBy(cur, r => r.date).entries()].sort().map(([d, rs]) => { const a = agg(rs); return { date: d, spend: Math.round(a.spend), results: a.results }; });
  return {
    client: client.name, currency: client.currency, resultLabel: client.resultLabel, goals: client.goals,
    period: { from: range.from, to: range.to, label: range.label }, previousPeriod: { from: range.prevFrom, to: range.prevTo },
    totals: { current: kpi(agg(cur)), previous: kpi(agg(prev)) },
    byPlatform: Object.keys(client.platforms).map(p => ({
      platform: PLATFORM_NAME[p], current: kpi(agg(cur.filter(r => r.platform === p))), previous: kpi(agg(prev.filter(r => r.platform === p))),
    })),
    daily: range.days <= 31 ? daily : undefined,
    campaigns: top(cur, r => r.platform + r.campaignId, r => `${PLATFORM_NAME[r.platform]} · ${r.campaign}`, 15),
    adsets: top(cur, r => r.platform + r.adsetId, r => `${PLATFORM_NAME[r.platform]} · ${r.campaign} › ${r.adset}`, 15),
    ads: top(cur, r => r.platform + r.adId, r => `${PLATFORM_NAME[r.platform]} · ${r.adset} › ${r.ad}`, 20),
    openAlerts: alerts.filter(a => !state.isResolved(a.id)).slice(0, 20).map(a => ({ severity: a.severity, title: a.title, where: a.where, evidence: a.evidence })),
    pacing: { month: pacing.month, total: round(pacing.total), platforms: pacing.platforms.map(p => round(p)) },
  };
}

async function allClientsContext(rangeFor) {
  const list = await Promise.all(getClients().map(async c => {
    const r = rangeFor(c);
    const [cur, prev, alerts, pacing] = await Promise.all([getRows(c, r.from, r.to), getRows(c, r.prevFrom, r.prevTo), computeAlerts(c), computePacing(c)]);
    const open = alerts.filter(a => !state.isResolved(a.id));
    return {
      client: c.name, currency: c.currency, goals: c.goals, period: { from: r.from, to: r.to },
      current: kpi(agg(cur)), previous: kpi(agg(prev)), openAlertCount: open.length,
      openAlerts: open.slice(0, 6).map(a => `${a.severity}: ${a.title} – ${a.where} – ${a.evidence}`),
      pacing: { used: pacing.total.used, projected: Math.round(pacing.total.projected), budget: pacing.total.budget, status: pacing.total.status },
    };
  }));
  return { scope: 'All clients (each in its own currency)', clients: list };
}

async function callClaude(messages, maxTokens = 1200) {
  const j = await httpJson('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: env.ANTHROPIC_MODEL, max_tokens: maxTokens, system: SYSTEM, messages }),
    retries: 2, timeoutMs: 120000,
  });
  return (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
}

/* Rule-based fallback when no ANTHROPIC_API_KEY is set */
function fallbackSummary(ctx) {
  if (ctx.clients) {
    return ctx.clients.map(c => {
      const k = c.current, cur = c.currency;
      return `**${c.client}** – ${money(k.spend, cur)} spend, ${k.results} results` + (k.cpr ? ` at ${money(k.cpr, cur)}` : '') +
        (c.goals.cprGoal ? ` (goal ${money(c.goals.cprGoal, cur)})` : '') + ` · ${c.openAlertCount} open alerts`;
    }).join('\n') + '\n\n_Rule-based summary. Add ANTHROPIC_API_KEY to enable the AI analyst._';
  }
  const c = ctx.totals.current, p = ctx.totals.previous, cur = ctx.currency, g = ctx.goals;
  const lines = [];
  const ch = (a, b) => (b ? ((a / b - 1) * 100).toFixed(1) + '%' : 'n/a');
  lines.push(`- Spend **${money(c.spend, cur)}** (${ch(c.spend, p.spend)} vs previous period), **${c.results}** ${ctx.resultLabel}` +
    (c.cpr ? ` at **${money(c.cpr, cur)}** each` : '') + (g.cprGoal ? ` – goal ${money(g.cprGoal, cur)}` : '') + '.');
  if (c.cpv && p.cpv) lines.push(`- Cost per visit ${money(c.cpv, cur, 1)} (was ${money(p.cpv, cur, 1)}); visit→result rate ${pct(c.cvr)} (was ${pct(p.cvr)}).`);
  if (c.cpr && p.cpr) {
    const cpvChange = c.cpv && p.cpv ? c.cpv / p.cpv - 1 : 0, cvrChange = c.cvr && p.cvr ? c.cvr / p.cvr - 1 : 0;
    lines.push(`- Main driver: ${Math.abs(cpvChange) > Math.abs(cvrChange) ? 'traffic cost (cost per visit)' : 'conversion rate'}.`);
  }
  ctx.openAlerts.slice(0, 3).forEach(a => lines.push(`- ${a.severity === 'urgent' ? '🔴' : a.severity === 'opportunity' ? '🟢' : '🟠'} ${a.title}: ${a.where} – ${a.evidence}`));
  lines.push('\n_Rule-based summary. Add ANTHROPIC_API_KEY to enable the AI analyst._');
  return lines.join('\n');
}

const summaryCache = new Map();

async function summary(ctx, cacheKey) {
  const hit = summaryCache.get(cacheKey);
  if (hit && Date.now() - hit.t < 30 * 60000) return hit.v;
  let text, ai = false;
  if (env.ANTHROPIC_API_KEY) {
    text = await callClaude([{ role: 'user', content:
      `Dashboard data:\n${JSON.stringify(ctx)}\n\nWrite an executive summary for the team: 3–5 bullets covering what changed vs the previous period and why ` +
      `(traffic cost vs conversion rate vs volume, which platform/campaign drove it), then "**Top actions**" with the 3 most valuable actions. Max 180 words.` }], 700);
    ai = true;
  } else text = fallbackSummary(ctx);
  const v = { text, ai, generatedAt: new Date().toISOString() };
  summaryCache.set(cacheKey, { t: Date.now(), v });
  return v;
}

async function ask(ctx, question, history) {
  if (!env.ANTHROPIC_API_KEY) return { text: fallbackSummary(ctx), ai: false };
  const msgs = [];
  (Array.isArray(history) ? history : []).slice(-8).forEach(m => {
    if ((m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string') msgs.push({ role: m.role, content: m.content.slice(0, 4000) });
  });
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  msgs.push({ role: 'user', content: question.slice(0, 2000) });
  for (let i = msgs.length - 1; i > 0; i--) { // keep roles alternating
    if (msgs[i].role === msgs[i - 1].role) { msgs[i - 1].content += '\n\n' + msgs[i].content; msgs.splice(i, 1); }
  }
  msgs[0] ={ role: 'user', content: `Dashboard data (current filters):\n${JSON.stringify(ctx)}\n\n---\n${msgs[0].content}` };
  return { text: await callClaude(msgs, 1500), ai: true };
}

module.exports = { clientContext, allClientsContext, summary, ask };
