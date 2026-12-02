// LinkedIn Marketing API (versioned REST) – read-only
// Needs: LINKEDIN_ACCESS_TOKEN (r_ads, r_ads_reporting) – or client ID/secret + refresh token –
// and per client platforms.linkedin.accountId (numeric sponsored account ID).
// Hierarchy is mapped as: Campaign group → Campaign → Creative.

const { env } = require('../config');
const { httpJson } = require('../util');

let token = { value: env.LINKEDIN_ACCESS_TOKEN, exp: env.LINKEDIN_REFRESH_TOKEN ? 0 : Infinity };

function configured(pc) {
  return !!((env.LINKEDIN_ACCESS_TOKEN || (env.LINKEDIN_REFRESH_TOKEN && env.LINKEDIN_CLIENT_ID)) && pc && pc.accountId);
}

async function accessToken() {
  if (token.value && Date.now() < token.exp - 60000) return token.value;
  if (!env.LINKEDIN_REFRESH_TOKEN) return env.LINKEDIN_ACCESS_TOKEN;
  const body = new URLSearchParams({
    grant_type: 'refresh_token', refresh_token: env.LINKEDIN_REFRESH_TOKEN,
    client_id: env.LINKEDIN_CLIENT_ID, client_secret: env.LINKEDIN_CLIENT_SECRET,
  });
  const j = await httpJson('https://www.linkedin.com/oauth/v2/accessToken', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(), retries: 2,
  });
  token = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return token.value;
}

async function li(pathAndQuery) {
  return httpJson('https://api.linkedin.com/rest/' + pathAndQuery, {
    headers: {
      Authorization: 'Bearer ' + await accessToken(),
      'LinkedIn-Version': env.LINKEDIN_API_VERSION,
      'X-Restli-Protocol-Version': '2.0.0',
    },
  });
}

async function listAll(path) {
  const out = [];
  let pageToken = null;
  for (let i = 0; i < 50; i++) {
    const sep = path.includes('?') ? '&' : '?';
    const j = await li(path + sep + 'pageSize=100' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''));
    out.push(...(j.elements || []));
    pageToken = j.metadata && j.metadata.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

const idOf = urn => String(urn || '').split(':').pop();
const dr = ymd => { const [y, m, d] = ymd.split('-').map(Number); return `(year:${y},month:${m},day:${d})`; };
const ymdOf = o => `${o.year}-${String(o.month).padStart(2, '0')}-${String(o.day).padStart(2, '0')}`;

function resultsFrom(el, metric) {
  const leads = Number(el.oneClickLeads) || 0, conv = Number(el.externalWebsiteConversions) || 0;
  if (metric === 'leads') return leads;
  if (metric === 'conversions') return conv;
  return leads + conv;
}

async function structure(pc) {
  const a = pc.accountId;
  const [groups, campaigns, creatives] = await Promise.all([
    listAll(`adAccounts/${a}/adCampaignGroups?q=search`),
    listAll(`adAccounts/${a}/adCampaigns?q=search`),
    listAll(`adAccounts/${a}/creatives?q=criteria`),
  ]);
  const groupName = {}, camp = {}, creative = {};
  groups.forEach(g => { groupName[idOf(g.id)] = g.name; });
  campaigns.forEach(c => { camp[idOf(c.id)] = { name: c.name, groupId: idOf(c.campaignGroup) }; });
  creatives.forEach(c => { creative[idOf(c.id)] = c; });
  return { groupName, camp, creative };
}

async function fetchRows(client, pc, from, to) {
  const acct = encodeURIComponent(`urn:li:sponsoredAccount:${pc.accountId}`);
  const fields = 'dateRange,pivotValues,costInLocalCurrency,impressions,clicks,landingPageClicks,externalWebsiteConversions,oneClickLeads,conversionValueInLocalCurrency';
  const [analytics, s] = await Promise.all([
    li(`adAnalytics?q=analytics&pivot=CREATIVE&timeGranularity=DAILY&dateRange=(start:${dr(from)},end:${dr(to)})&accounts=List(${acct})&fields=${fields}`),
    structure(pc),
  ]);
  return (analytics.elements || []).map(el => {
    const crId = idOf(el.pivotValues && el.pivotValues[0]);
    const cr = s.creative[crId] || {};
    const campId = idOf(cr.campaign);
    const c = s.camp[campId] || { name: 'Campaign ' + campId, groupId: 'unknown' };
    return {
      date: ymdOf(el.dateRange.start), platform: 'linkedin',
      campaignId: c.groupId, campaign: s.groupName[c.groupId] || 'Campaign group ' + c.groupId,
      adsetId: campId, adset: c.name,
      adId: crId, ad: cr.name || 'Creative ' + crId,
      spend: Number(el.costInLocalCurrency) || 0, impressions: Number(el.impressions) || 0,
      clicks: Number(el.clicks) || 0, visits: Number(el.landingPageClicks) || Number(el.clicks) || 0,
      results: resultsFrom(el, pc.resultMetric), revenue: Number(el.conversionValueInLocalCurrency) || 0,
    };
  });
}

async function fetchExtras(client, pc) {
  const s = await structure(pc);
  const problems = [];
  Object.keys(s.creative).forEach(id => {
    const cr = s.creative[id];
    const review = cr.review && cr.review.status;
    if (cr.intendedStatus === 'ACTIVE' && review === 'REJECTED') {
      const c = s.camp[idOf(cr.campaign)] || {};
      problems.push({ platform: 'linkedin', adId: id, ad: cr.name || 'Creative ' + id, adset: c.name || '', campaign: s.groupName[c.groupId] || '', status: 'REJECTED' });
    }
  });
  return { frequency: {}, problems, adsets: [] };
}

async function test(pc) {
  const j = await li(`adAccounts/${pc.accountId}`);
  return `${j.name} · ${j.currency} · ${j.status}`;
}

module.exports = { configured, fetchRows, fetchExtras, test };
