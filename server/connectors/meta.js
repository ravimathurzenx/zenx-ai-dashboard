// Meta Marketing API (Facebook / Instagram ads) – read-only
// Needs: META_ACCESS_TOKEN (System User token with ads_read) and per client platforms.meta.accountId ("act_…")

const { env } = require('../config');
const { httpJson } = require('../util');

function configured(pc) { return !!(env.META_ACCESS_TOKEN && pc && pc.accountId); }

function qs(params) {
  return Object.keys(params).map(k => {
    const v = typeof params[k] === 'object' ? JSON.stringify(params[k]) : params[k];
    return encodeURIComponent(k) + '=' + encodeURIComponent(v);
  }).join('&');
}

async function graph(path, params) {
  // Token goes in the Authorization header, not the URL, so it never lands in logs or paging links
  const headers = { Authorization: 'Bearer ' + env.META_ACCESS_TOKEN };
  let url = `https://graph.facebook.com/${env.META_API_VERSION}/${path}?` + qs(params);
  const out = [];
  for (let page = 0; url && page < 100; page++) {
    const body = await httpJson(url, { headers });
    if (!Array.isArray(body.data)) return body; // single object
    out.push(...body.data);
    url = body.paging && body.paging.next;
  }
  return out;
}

function actionValue(list, type) {
  if (!list || !type) return 0;
  const types = Array.isArray(type) ? type : [type];
  return list.filter(a => types.includes(a.action_type)).reduce((s, a) => s + (Number(a.value) || 0), 0);
}

async function fetchRows(client, pc, from, to) {
  const rows = await graph(`${pc.accountId}/insights`, {
    level: 'ad',
    time_increment: 1,
    time_range: { since: from, until: to },
    fields: 'campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,spend,impressions,inline_link_clicks,actions,action_values',
    limit: 500,
  });
  return rows.map(r => ({
    date: r.date_start,
    platform: 'meta',
    campaignId: r.campaign_id, campaign: r.campaign_name,
    adsetId: r.adset_id, adset: r.adset_name,
    adId: r.ad_id, ad: r.ad_name,
    spend: Number(r.spend) || 0,
    impressions: Number(r.impressions) || 0,
    clicks: Number(r.inline_link_clicks) || 0,
    visits: actionValue(r.actions, 'landing_page_view'),
    results: actionValue(r.actions, pc.resultActionType),
    revenue: pc.revenueActionType ? actionValue(r.action_values, pc.revenueActionType) : 0,
  }));
}

// Frequency (last 7 days), flagged ads and live-ad counts for running ad sets
async function fetchExtras(client, pc) {
  const [freqRows, adsets, ads] = await Promise.all([
    graph(`${pc.accountId}/insights`, { level: 'ad', date_preset: 'last_7d', fields: 'ad_id,frequency', limit: 500 }),
    graph(`${pc.accountId}/adsets`, { fields: 'id,name,campaign{name}', effective_status: ['ACTIVE'], limit: 500 }),
    graph(`${pc.accountId}/ads`, { fields: 'id,name,effective_status,adset_id', effective_status: ['ACTIVE', 'WITH_ISSUES', 'DISAPPROVED'], limit: 500 }),
  ]);
  const frequency = {};
  freqRows.forEach(r => { frequency['meta:' + r.ad_id] = Number(r.frequency) || 0; });

  const live = {};
  adsets.forEach(a => { live[a.id] = { platform: 'meta', id: a.id, name: a.name, campaign: a.campaign ? a.campaign.name : '', liveAds: 0 }; });
  const problems = [];
  ads.forEach(ad => {
    const s = live[ad.adset_id];
    if (!s) return; // ad set not running
    if (ad.effective_status === 'ACTIVE') s.liveAds++;
    else problems.push({ platform: 'meta', adId: ad.id, ad: ad.name, adset: s.name, campaign: s.campaign, status: ad.effective_status });
  });
  return { frequency, problems, adsets: Object.values(live) };
}

async function test(pc) {
  const info = await graph(pc.accountId, { fields: 'name,currency,timezone_name,account_status' });
  return `${info.name} · ${info.currency} · ${info.timezone_name}`;
}

async function listActionTypes(pc) { // helper for picking resultActionType
  const rows = await graph(`${pc.accountId}/insights`, { level: 'account', fields: 'actions', date_preset: 'last_30d' });
  return ((rows[0] && rows[0].actions) || []).sort((a, b) => b.value - a.value);
}

module.exports = { configured, fetchRows, fetchExtras, test, listActionTypes };
