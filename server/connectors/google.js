// Google Ads API (REST, GAQL searchStream) – read-only
// Needs: developer token, OAuth client ID/secret + refresh token, optional MCC login-customer-id,
// and per client platforms.google.customerId ("123-456-7890").

const { env } = require('../config');
const { httpJson } = require('../util');

let token = { value: null, exp: 0 };

function configured(pc) {
  return !!(env.GOOGLE_ADS_DEVELOPER_TOKEN && env.GOOGLE_ADS_CLIENT_ID && env.GOOGLE_ADS_CLIENT_SECRET &&
    env.GOOGLE_ADS_REFRESH_TOKEN && pc && pc.customerId);
}

let pending = null;
function accessToken() {
  if (token.value && Date.now() < token.exp - 60000) return Promise.resolve(token.value);
  if (!pending) pending = fetchToken().finally(() => { pending = null; });
  return pending;
}

async function fetchToken() {
  const body = new URLSearchParams({
    client_id: env.GOOGLE_ADS_CLIENT_ID, client_secret: env.GOOGLE_ADS_CLIENT_SECRET,
    refresh_token: env.GOOGLE_ADS_REFRESH_TOKEN, grant_type: 'refresh_token',
  });
  const j = await httpJson('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(), retries: 2,
  });
  token = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return token.value;
}

const cid = id => String(id).replace(/-/g, '');

async function gaql(pc, query) {
  const headers = {
    Authorization: 'Bearer ' + await accessToken(),
    'developer-token': env.GOOGLE_ADS_DEVELOPER_TOKEN,
    'Content-Type': 'application/json',
  };
  if (env.GOOGLE_ADS_LOGIN_CUSTOMER_ID) headers['login-customer-id'] = cid(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID);
  const url = `https://googleads.googleapis.com/${env.GOOGLE_ADS_API_VERSION}/customers/${cid(pc.customerId)}/googleAds:searchStream`;
  const batches = await httpJson(url, { method: 'POST', headers, body: JSON.stringify({ query }) });
  const out = [];
  (Array.isArray(batches) ? batches : [batches]).forEach(b => (b.results || []).forEach(r => out.push(r)));
  return out;
}

const micros = v => (Number(v) || 0) / 1e6;
const pretty = s => String(s || 'AD').toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

async function fetchRows(client, pc, from, to) {
  const where = `segments.date BETWEEN '${from}' AND '${to}' AND metrics.impressions > 0`;
  const [adRows, campRows] = await Promise.all([
    gaql(pc, `SELECT segments.date, campaign.id, campaign.name, ad_group.id, ad_group.name,
      ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.ad.type,
      metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value
      FROM ad_group_ad WHERE ${where}`),
    // Campaign totals catch spend that has no ad-level rows (Performance Max, etc.)
    gaql(pc, `SELECT segments.date, campaign.id, campaign.name, campaign.advertising_channel_type,
      metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value
      FROM campaign WHERE ${where}`),
  ]);

  const rows = [];
  const covered = {};
  adRows.forEach(r => {
    const ad = (r.adGroupAd && r.adGroupAd.ad) || {};
    const m = r.metrics || {};
    const row = {
      date: r.segments.date, platform: 'google',
      campaignId: r.campaign.id, campaign: r.campaign.name,
      adsetId: r.adGroup.id, adset: r.adGroup.name,
      adId: ad.id, ad: ad.name || `${pretty(ad.type)} #${ad.id}`,
      spend: micros(m.costMicros), impressions: Number(m.impressions) || 0, clicks: Number(m.clicks) || 0,
      results: Number(m.conversions) || 0, revenue: Number(m.conversionsValue) || 0,
    };
    row.visits = row.clicks;
    rows.push(row);
    const k = row.date + '|' + row.campaignId;
    const c = covered[k] || (covered[k] = { spend: 0, impressions: 0, clicks: 0, results: 0, revenue: 0 });
    ['spend', 'impressions', 'clicks', 'results', 'revenue'].forEach(f => { c[f] += row[f]; });
  });

  campRows.forEach(r => {
    const m = r.metrics || {};
    const c = covered[r.segments.date + '|' + r.campaign.id] || { spend: 0, impressions: 0, clicks: 0, results: 0, revenue: 0 };
    const rest = {
      spend: micros(m.costMicros) - c.spend, impressions: (Number(m.impressions) || 0) - c.impressions,
      clicks: (Number(m.clicks) || 0) - c.clicks, results: (Number(m.conversions) || 0) - c.results,
      revenue: (Number(m.conversionsValue) || 0) - c.revenue,
    };
    if (rest.spend < 0.01 && rest.impressions <= 0) return;
    const label = r.campaign.advertisingChannelType === 'PERFORMANCE_MAX' ? 'Performance Max (asset groups)' : 'Campaign-level (no ad breakdown)';
    rows.push({
      date: r.segments.date, platform: 'google',
      campaignId: r.campaign.id, campaign: r.campaign.name,
      adsetId: r.campaign.id + ':rest', adset: label, adId: r.campaign.id + ':rest', ad: label,
      spend: Math.max(0, rest.spend), impressions: Math.max(0, rest.impressions), clicks: Math.max(0, rest.clicks),
      visits: Math.max(0, rest.clicks), results: Math.max(0, rest.results), revenue: Math.max(0, rest.revenue),
    });
  });
  return rows;
}

async function fetchExtras(client, pc) {
  const rows = await gaql(pc, `SELECT campaign.name, ad_group.name, ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.ad.type,
    ad_group_ad.policy_summary.approval_status FROM ad_group_ad
    WHERE ad_group_ad.status = 'ENABLED' AND ad_group.status = 'ENABLED' AND campaign.status = 'ENABLED'
    AND ad_group_ad.policy_summary.approval_status = 'DISAPPROVED'`);
  const problems = rows.map(r => {
    const ad = r.adGroupAd.ad || {};
    return { platform: 'google', adId: ad.id, ad: ad.name || `${pretty(ad.type)} #${ad.id}`, adset: r.adGroup.name, campaign: r.campaign.name, status: 'DISAPPROVED' };
  });
  return { frequency: {}, problems, adsets: [] };
}

async function test(pc) {
  const r = await gaql(pc, 'SELECT customer.descriptive_name, customer.currency_code, customer.time_zone FROM customer LIMIT 1');
  const c = (r[0] && r[0].customer) || {};
  return `${c.descriptiveName} · ${c.currencyCode} · ${c.timeZone}`;
}

module.exports = { configured, fetchRows, fetchExtras, test };
