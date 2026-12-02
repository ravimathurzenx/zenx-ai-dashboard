// Alerts engine (same rules as the Slack scripts) + budget pacing

const { getRows, getExtras } = require('./data');
const { todayIn, hourIn, shift, daysInMonth, agg, groupBy, money, num, pct, hashId } = require('./util');

const PLATFORM_NAME = { meta: 'Meta', google: 'Google Ads', linkedin: 'LinkedIn' };
const LEVEL_NAME = { meta: ['Campaign', 'Ad set', 'Ad'], google: ['Campaign', 'Ad group', 'Ad'], linkedin: ['Campaign group', 'Campaign', 'Creative'] };
const SEVERITY_ORDER = { urgent: 0, action: 1, opportunity: 2, watch: 3 };

function rulesFor(client, campaignName) {
  const r = Object.assign({}, client.rules);
  const name = String(campaignName || '').toLowerCase();
  const o = client.campaignRules.find(x => name.includes(String(x.match || '').toLowerCase()));
  if (o) Object.assign(r, o);
  const g = client.goals;
  if (r.pauseCPR == null) r.pauseCPR = g.cprRed || (g.cprGoal ? g.cprGoal * 2.5 : null);
  return r;
}

/* ============================== PACING ============================== */

async function computePacing(client) {
  const tz = client.timezone;
  const today = todayIn(tz);
  const monthStart = today.slice(0, 8) + '01';
  const rows = await getRows(client, monthStart, today);
  const dim = daysInMonth(today);
  const elapsed = Math.max(0.5, (Number(today.slice(8)) - 1) + hourIn(tz) / 24); // days elapsed incl. part of today
  const r = client.rules;

  const line = (key, spend, budget) => {
    const projected = spend / elapsed * dim;
    const remainingDays = Math.max(0.5, dim - elapsed);
    const out = {
      key, name: key === 'total' ? 'All platforms' : PLATFORM_NAME[key], spend, budget: budget || null,
      projected, monthElapsed: elapsed / dim, used: budget ? spend / budget : null,
      dailyNeeded: budget ? Math.max(0, budget - spend) / remainingDays : null,
      dailyAvg: spend / elapsed, status: 'no_budget',
    };
    if (budget) out.status = projected > budget * r.paceOver ? 'over' : projected < budget * r.paceUnder ? 'under' : 'on_track';
    return out;
  };

  const platforms = Object.keys(client.platforms).map(p =>
    line(p, agg(rows.filter(x => x.platform === p)).spend, client.budgets[p]));
  const sumPlatformBudgets = platforms.reduce((s, p) => s + (p.budget || 0), 0);
  const total = line('total', agg(rows).spend, client.budgets.monthly || sumPlatformBudgets || null);
  return { month: today.slice(0, 7), daysInMonth: dim, daysElapsed: elapsed, total, platforms };
}

/* ============================== ALERTS ============================== */

async function computeAlerts(client) {
  const tz = client.timezone, cur = client.currency;
  const today = todayIn(tz), y = shift(today, -1), w7a = shift(today, -7);
  const [rows, extras, pacing] = await Promise.all([getRows(client, w7a, today), getExtras(client), computePacing(client)]);
  const rows7 = rows.filter(r => r.date <= y);
  const rowsT = rows.filter(r => r.date === today);
  const rowsY = rows.filter(r => r.date === y);
  const g = client.goals;
  const unit = client.resultUnit, label = client.resultLabel;
  const M = (n, dp) => money(n, cur, dp);
  const out = [];
  const push = (a) => out.push(Object.assign(a, {
    id: hashId(`${client.id}|${a.rule}|${a.key || ''}`), clientId: client.id, clientName: client.name, currency: cur,
  }));

  /* 1. Tracking check – today's results far below the 7-day pace (per conversion campaign) */
  const hour = hourIn(tz);
  const camps7 = groupBy(rows7, r => r.platform + '|' + r.campaignId);
  let tracked = 0, flagged = 0;
  camps7.forEach((cr, key) => {
    const name = cr[0].campaign, platform = cr[0].platform;
    const r = rulesFor(client, name);
    if (!r.trackResults || !r.trackingCheck) return;
    const res7 = agg(cr).results;
    const expected = res7 / 7 * (hour / 24);
    if (expected < 1) return;
    tracked++;
    const t = agg(rowsT.filter(x => x.platform + '|' + x.campaignId === key));
    if (t.spend >= r.trackingMinSpend && t.results < expected * 0.5) {
      flagged++;
      push({
        severity: 'urgent', rule: 'tracking', key, platform,
        title: 'Possible tracking issue', where: `${PLATFORM_NAME[platform]} · ${name}`,
        evidence: `${num(t.results)} ${label} today after ${M(t.spend)} spend – expected ~${expected.toFixed(1)} by now (7-day pace ${(res7 / 7).toFixed(1)}/day).`,
        action: `Confirm the ${unit} conversion event is firing (Events Manager / Google tag / Insight tag). Volumes can be lumpy early in the day.`,
      });
    }
  });
  if (tracked >= 2 && flagged === tracked) {
    push({
      severity: 'urgent', rule: 'tracking_all', key: today, platform: 'all',
      title: 'All conversion campaigns below pace at once', where: 'Whole account',
      evidence: `${flagged} of ${tracked} conversion campaigns are under 50% of their usual pace today.`,
      action: 'This pattern points to the pixel / tag or the website, not the ads. Tech to check the booking flow now.',
    });
  }

  /* 2. Disapproved / flagged ads in running ad sets */
  extras.problems.forEach(p => push({
    severity: 'urgent', rule: 'flagged_ad', key: p.platform + p.adId, platform: p.platform,
    title: `Ad ${String(p.status).toLowerCase().replace('_', ' ')}`, where: `${PLATFORM_NAME[p.platform]} · ${p.campaign} › ${p.adset} › ${p.ad}`,
    evidence: `Status: ${p.status}.`, action: 'Open the ad in the platform, fix the policy issue or replace the ad.',
  }));

  /* 3. Ad sets with too few live ads (Meta) */
  extras.adsets.forEach(s => {
    const r = rulesFor(client, s.campaign);
    if (s.liveAds < r.minLiveAdsPerAdset) push({
      severity: 'action', rule: 'few_ads', key: s.platform + s.id, platform: s.platform,
      title: 'Add creatives', where: `${PLATFORM_NAME[s.platform]} · ${s.campaign} › ${s.name}`,
      evidence: `Only ${s.liveAds} live ad${s.liveAds === 1 ? '' : 's'} (minimum ${r.minLiveAdsPerAdset}).`,
      action: `Add at least ${r.minLiveAdsPerAdset - s.liveAds} more creative${r.minLiveAdsPerAdset - s.liveAds === 1 ? '' : 's'} (e.g. a 9x16 version).`,
    });
  });

  /* 4. Ad-level rules on 7-day data */
  const ads7 = groupBy(rows7, r => r.platform + '|' + r.adId);
  ads7.forEach((ar, key) => {
    const a = agg(ar), x = ar[0], r = rulesFor(client, x.campaign);
    const L = LEVEL_NAME[x.platform];
    const where = `${PLATFORM_NAME[x.platform]} · ${x.campaign} › ${x.adset} › ${x.ad}`;
    const campSpend = agg(camps7.get(x.platform + '|' + x.campaignId) || []).spend;
    const share = campSpend ? a.spend / campSpend : 0;
    let paused = false;

    if (a.spend >= r.pauseMinSpend) {
      if (r.trackResults && r.pauseCPR && (a.results === 0 || a.cpr > r.pauseCPR)) {
        paused = true;
        push({
          severity: 'action', rule: 'pause', key, platform: x.platform, title: 'Pause recommended', where,
          evidence: `${M(a.spend)} in 7 days, ${num(a.results)} ${label}` + (a.cpr ? ` = ${M(a.cpr)} per ${unit} (limit ${M(r.pauseCPR)})` : '') + '.',
          action: `Pause this ${L[2].toLowerCase()} and move budget to better performers in the same ${L[1].toLowerCase()}.`,
        });
      } else if (!r.trackResults && g.maxCostPerVisit && a.cpv && a.cpv > g.maxCostPerVisit * 1.5) {
        paused = true;
        push({
          severity: 'action', rule: 'pause_cpv', key, platform: x.platform, title: 'Pause recommended', where,
          evidence: `${M(a.cpv, 1)} per visit over 7 days (limit ${M(g.maxCostPerVisit)}).`,
          action: 'Top-of-funnel ad buying traffic too expensively – pause or replace.',
        });
      } else if (r.trackResults && g.maxCostPerVisit && a.cpv && a.cpv > g.maxCostPerVisit) {
        push({
          severity: 'watch', rule: 'refresh_cpv', key, platform: x.platform, title: 'Refresh creative (keep running)', where,
          evidence: `${a.cpr ? M(a.cpr) + ' per ' + unit + ' is OK, but ' : ''}${M(a.cpv, 1)} per visit (limit ${M(g.maxCostPerVisit)}).`,
          action: 'It still converts – brief a refreshed version rather than pausing.',
        });
      }
    }
    const freq = extras.frequency[x.platform + ':' + x.adId];
    if (!paused && freq && freq > r.freqCap) {
      push({
        severity: 'action', rule: 'frequency', key, platform: x.platform,
        title: share >= 0.3 ? 'Request fresh creatives' : 'Replace creative', where,
        evidence: `7-day frequency ${freq.toFixed(2)} (cap ${r.freqCap})` + (share >= 0.3 ? `, carrying ${pct(share, 0)} of campaign spend.` : '.'),
        action: share >= 0.3 ? `Brief 2–3 new creatives for this ${L[1].toLowerCase()} before it fatigues further.` : 'Swap in a new creative.',
      });
    }
    if (a.impressions >= r.lowCtrMinImpressions && a.ctr != null && a.ctr < r.minCTR) {
      push({
        severity: 'watch', rule: 'low_ctr', key, platform: x.platform, title: 'Low CTR', where,
        evidence: `CTR ${pct(a.ctr, 2)} on ${num(a.impressions, cur)} impressions (floor ${pct(r.minCTR, 1)}).`,
        action: 'Test a new hook / thumbnail.',
      });
    }
  });

  /* 5. Ad sets: scale / hold */
  const sets7 = groupBy(rows7, r => r.platform + '|' + r.adsetId);
  const setsY = groupBy(rowsY, r => r.platform + '|' + r.adsetId);
  sets7.forEach((sr, key) => {
    const a = agg(sr), x = sr[0], r = rulesFor(client, x.campaign);
    if (!r.trackResults || !g.cprGoal) return;
    const where = `${PLATFORM_NAME[x.platform]} · ${x.campaign} › ${x.adset}`;
    if (a.cpr && a.cpr < g.cprGoal && a.results >= r.minResultsToScale) {
      push({
        severity: 'opportunity', rule: 'scale', key, platform: x.platform, title: 'Scale opportunity', where,
        evidence: `7-day ${M(a.cpr)} per ${unit} on ${num(a.results)} ${label} (goal ${M(g.cprGoal)}).`,
        action: 'Raise budget ~20% and re-check in 3 days.',
      });
    } else {
      const yd = setsY.get(key) ? agg(setsY.get(key)) : null;
      if (yd && yd.cpr && yd.cpr < g.cprGoal && (!a.cpr || a.cpr >= g.cprGoal)) push({
        severity: 'watch', rule: 'hold', key, platform: x.platform, title: 'Hold budget', where,
        evidence: `Yesterday ${M(yd.cpr)} per ${unit} is under goal, but the 7-day figure is ${a.cpr ? M(a.cpr) : 'no ' + label}.`,
        action: 'Scale only after 2–3 more days like yesterday.',
      });
    }
  });

  /* 6. Campaign above the red line */
  if (g.cprRed) camps7.forEach((cr, key) => {
    const a = agg(cr), x = cr[0], r = rulesFor(client, x.campaign);
    if (!r.trackResults || !a.cpr || a.cpr <= g.cprRed || a.spend < r.pauseMinSpend) return;
    push({
      severity: 'action', rule: 'red_line', key, platform: x.platform, title: 'Campaign above the red line', where: `${PLATFORM_NAME[x.platform]} · ${x.campaign}`,
      evidence: `7-day ${M(a.cpr)} per ${unit} (red line ${M(g.cprRed)}, goal ${M(g.cprGoal)}).`,
      action: 'Cut the weakest ad sets / ads and review audience and landing page.',
    });
  });

  /* 7. Account level: yesterday vs 7-day average, funnel */
  const w = agg(rows7), yd = agg(rowsY);
  const avgSpend = w.spend / 7, avgRes = w.results / 7;
  if (avgSpend > 0 && yd.spend === 0) push({
    severity: 'urgent', rule: 'no_spend', key: y, platform: 'all', title: 'No spend yesterday', where: 'Whole account',
    evidence: `7-day average is ${M(avgSpend)}/day.`, action: 'Check billing, payment method, disapprovals and paused campaigns.',
  });
  if (g.cprGoal && yd.spend >= g.cprGoal * 3 && yd.results === 0) push({
    severity: 'urgent', rule: 'zero_results', key: y, platform: 'all', title: `Zero ${label} yesterday`, where: 'Whole account',
    evidence: `${M(yd.spend)} spent with no ${label}.`, action: 'Check conversion tracking and the landing page.',
  });
  if (avgSpend > 0 && yd.spend > avgSpend * client.rules.spendSpike) push({
    severity: 'watch', rule: 'spend_spike', key: y, platform: 'all', title: 'Spend spike', where: 'Whole account',
    evidence: `${M(yd.spend)} yesterday vs 7-day average ${M(avgSpend)}.`, action: 'Check for budget edits or broad-match / Advantage+ expansion.',
  });
  if (avgRes >= 3 && yd.results < avgRes * client.rules.convDrop) push({
    severity: 'action', rule: 'conv_drop', key: y, platform: 'all', title: `${label[0].toUpperCase() + label.slice(1)} dropped`, where: 'Whole account',
    evidence: `${num(yd.results)} yesterday vs 7-day average ${avgRes.toFixed(1)}.`, action: 'Compare by platform and campaign to find where the drop came from.',
  });
  if (g.targetConvRate && g.maxCostPerVisit && w.visits >= 50 && w.cpv <= g.maxCostPerVisit && w.cvr < g.targetConvRate) push({
    severity: 'action', rule: 'funnel', key: w7a, platform: 'all', title: 'Landing page / funnel is the bottleneck', where: 'Whole account',
    evidence: `Visits cost ${M(w.cpv, 1)} (on target) but only ${pct(w.cvr)} convert (aim ${pct(g.targetConvRate, 0)}) – 1 in ${Math.round(1 / Math.max(w.cvr, 0.0001))}.`,
    action: 'Prioritise landing page and booking-flow fixes over media changes.',
  });

  /* 8. Pacing */
  [pacing.total, ...pacing.platforms].forEach(p => {
    if (!p.budget || pacing.daysElapsed < 3) return;
    if (p.status === 'over') push({
      severity: 'action', rule: 'pace_over', key: pacing.month + p.key, platform: p.key === 'total' ? 'all' : p.key, title: 'Over-pacing', where: p.name,
      evidence: `Projected ${M(p.projected)} vs budget ${M(p.budget)} (${pct(p.projected / p.budget, 0)}).`,
      action: `Reduce daily spend to ~${M(p.dailyNeeded)}/day to land on budget.`,
    });
    else if (p.status === 'under') push({
      severity: 'watch', rule: 'pace_under', key: pacing.month + p.key, platform: p.key === 'total' ? 'all' : p.key, title: 'Under-pacing', where: p.name,
      evidence: `Projected ${M(p.projected)} vs budget ${M(p.budget)} (${pct(p.projected / p.budget, 0)}).`,
      action: `Can spend ~${M(p.dailyNeeded)}/day for the rest of the month – put it on the best ${unit}-cost campaigns.`,
    });
  });

  out.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return out;
}

module.exports = { computeAlerts, computePacing, PLATFORM_NAME, LEVEL_NAME };
