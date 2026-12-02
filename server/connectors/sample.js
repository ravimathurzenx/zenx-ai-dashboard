// Realistic, deterministic SAMPLE data for clients marked "sample": true.
// Lets the team use every screen before platform API access is approved.

const { todayIn, hourIn, shift } = require('../util');

function rng(seed) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 16777619); }
  return () => {
    h += 0x6D2B79F5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STRUCTURE = {
  meta: [
    { name: 'TOF – Prospecting', tof: true, adsets: [
      { name: 'Broad 25–45', ads: ['Myth buster 4x5', 'Myth buster 9x16', 'Founder story reel'] },
      { name: 'Interest – Wellness', ads: ['Testimonial reel', 'Offer static'] }] },
    { name: 'MOF – Retargeting 30D', adsets: [
      { name: 'Site visitors 30D', ads: ['Consultation reminder'] }] },
    { name: 'Conversions – Bookings', adsets: [
      { name: 'Advantage+ audience', ads: ['Problem / solution', 'UGC review', 'Carousel – benefits'] }] },
  ],
  google: [
    { name: 'Search – Brand', adsets: [{ name: 'Brand exact', ads: ['RSA – Brand'] }] },
    { name: 'Search – Generic', adsets: [
      { name: 'Core keywords', ads: ['RSA – Core A', 'RSA – Core B'] },
      { name: 'Competitor terms', ads: ['RSA – Competitor'] }] },
    { name: 'Performance Max – Leads', adsets: [{ name: 'Performance Max (asset groups)', ads: ['Performance Max (asset groups)'] }] },
  ],
  linkedin: [
    { name: 'Lead Gen – Decision makers', adsets: [
      { name: 'Director+ – Lead form', ads: ['Carousel – Case study', 'Single image – Guide'] },
      { name: 'Company list – ABM', ads: ['Document ad – Playbook'] }] },
    { name: 'Retargeting – Website', adsets: [{ name: 'Visitors 90D', ads: ['Video – Product demo'] }] },
  ],
};

// Per-ad "personality" so alerts and opportunities show up like in real accounts
const QUIRKS = {
  'Offer static': { cpv: 2.1, cvr: 0.35 },
  'Testimonial reel': { cpv: 1.1, cvr: 1.3 },
  'UGC review': { cpv: 0.9, cvr: 1.5 },
  'RSA – Competitor': { cpv: 1.8, cvr: 0.2 },
  'RSA – Brand': { cpv: 0.5, cvr: 2.2 },
  'Document ad – Playbook': { cpv: 1.6, cvr: 0.4 },
};
const FREQ = { 'Testimonial reel': 2.34, 'Problem / solution': 1.92, 'Consultation reminder': 2.71 };
const PROBLEMS = { meta: [{ ad: 'Offer static', status: 'WITH_ISSUES' }], google: [{ ad: 'RSA – Competitor', status: 'DISAPPROVED' }], linkedin: [] };

const PLATFORM_SHARE = { meta: 0.6, google: 0.3, linkedin: 0.25 };

function ids(platform, c, s, a) {
  return { campaignId: `${platform}-c${c}`, adsetId: `${platform}-c${c}-s${s}`, adId: `${platform}-c${c}-s${s}-a${a}` };
}

function platformDailyBudget(client, platform) {
  const b = client.budgets || {};
  const monthly = b[platform] || (b.monthly ? b.monthly * (PLATFORM_SHARE[platform] || 0.3) : 50000);
  return monthly / 30 * (client.sampleSpendFactor || 1);
}

function fetchRows(client, platform, from, to) {
  const today = todayIn(client.timezone);
  const dayFrac = Math.max(0.04, hourIn(client.timezone) / 24);
  const g = client.goals;
  const baseCpv = g.maxCostPerVisit || 20;
  const baseCvr = g.targetConvRate || 0.04;
  const struct = STRUCTURE[platform] || [];
  const ads = [];
  struct.forEach((c, ci) => c.adsets.forEach((s, si) => s.ads.forEach((a, ai) => ads.push({ c, s, a, ci, si, ai }))));
  const dailyBudget = platformDailyBudget(client, platform);

  // Static ad parameters
  const params = ads.map(x => {
    const r = rng(`${client.id}|${platform}|${x.a}`);
    const q = QUIRKS[x.a] || {};
    return {
      weight: 0.5 + r() * 1.5,
      cpv: baseCpv * (0.65 + r() * 0.6) * (q.cpv || 1) * (x.c.tof ? 0.6 : 1),
      cvr: baseCvr * (0.55 + r() * 0.9) * (q.cvr || 1) * (x.c.tof ? 0.35 : 1),
      ctr: 0.006 + r() * 0.02,
      clickToVisit: platform === 'meta' ? 0.7 + r() * 0.2 : 1,
    };
  });
  const totalWeight = params.reduce((s, p) => s + p.weight, 0);

  const rows = [];
  for (let d = from; d <= to && d <= today; d = shift(d, 1)) {
    const dayR = rng(`${client.id}|${platform}|${d}`);
    const dayMood = 0.8 + dayR() * 0.4; // account-level daily swing
    ads.forEach((x, i) => {
      const p = params[i];
      const r = rng(`${client.id}|${platform}|${x.a}|${d}`);
      let spend = dailyBudget * (p.weight / totalWeight) * dayMood * (0.75 + r() * 0.5);
      if (d === today) spend *= dayFrac;
      const visits = spend / (p.cpv * (0.85 + r() * 0.3));
      const clicks = visits / p.clickToVisit;
      const impressions = clicks / (p.ctr * (0.85 + r() * 0.3));
      const results = Math.floor(visits * p.cvr * (0.7 + r() * 0.6) + r());
      rows.push(Object.assign({
        date: d, platform,
        campaign: x.c.name, adset: x.s.name, ad: x.a,
        spend: Number(spend.toFixed(2)), impressions: Math.round(impressions), clicks: Math.round(clicks),
        visits: Math.round(visits), results, revenue: 0,
      }, ids(platform, x.ci, x.si, x.ai)));
    });
  }
  return rows;
}

function fetchExtras(client, platform) {
  const struct = STRUCTURE[platform] || [];
  const frequency = {}, adsets = [], problems = [];
  const bad = new Set((PROBLEMS[platform] || []).map(p => p.ad));
  struct.forEach((c, ci) => c.adsets.forEach((s, si) => {
    let live = 0;
    s.ads.forEach((a, ai) => {
      const id = ids(platform, ci, si, ai);
      if (platform === 'meta') frequency['meta:' + id.adId] = FREQ[a] || Number((1.1 + rng(client.id + a)() * 0.4).toFixed(2));
      const prob = (PROBLEMS[platform] || []).find(p => p.ad === a);
      if (prob) problems.push({ platform, adId: id.adId, ad: a, adset: s.name, campaign: c.name, status: prob.status });
      if (!bad.has(a)) live++;
    });
    if (platform === 'meta') adsets.push({ platform, id: ids(platform, ci, si, 0).adsetId, name: s.name, campaign: c.name, liveAds: live });
  }));
  return { frequency, problems, adsets };
}

module.exports = { fetchRows, fetchExtras };
