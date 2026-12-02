const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env') });

const e = process.env;
const env = {
  PORT: Number(e.PORT) || 3000,
  HOST: e.HOST || '',
  DASHBOARD_PASSWORD: e.DASHBOARD_PASSWORD || '',
  SESSION_SECRET: e.SESSION_SECRET || '',
  COOKIE_SECURE: e.COOKIE_SECURE === 'true',
  DEFAULT_TIMEZONE: e.DEFAULT_TIMEZONE || 'Asia/Kolkata',

  // Cache: data for ranges that include today refreshes often; past days rarely change
  LIVE_TTL_MS: (Number(e.LIVE_CACHE_MINUTES) || 5) * 60000,
  HIST_TTL_MS: (Number(e.HISTORY_CACHE_MINUTES) || 360) * 60000,

  META_ACCESS_TOKEN: e.META_ACCESS_TOKEN || '',
  META_API_VERSION: e.META_API_VERSION || 'v24.0',

  GOOGLE_ADS_DEVELOPER_TOKEN: e.GOOGLE_ADS_DEVELOPER_TOKEN || '',
  GOOGLE_ADS_CLIENT_ID: e.GOOGLE_ADS_CLIENT_ID || '',
  GOOGLE_ADS_CLIENT_SECRET: e.GOOGLE_ADS_CLIENT_SECRET || '',
  GOOGLE_ADS_REFRESH_TOKEN: e.GOOGLE_ADS_REFRESH_TOKEN || '',
  GOOGLE_ADS_LOGIN_CUSTOMER_ID: e.GOOGLE_ADS_LOGIN_CUSTOMER_ID || '',
  GOOGLE_ADS_API_VERSION: e.GOOGLE_ADS_API_VERSION || 'v22',

  LINKEDIN_ACCESS_TOKEN: e.LINKEDIN_ACCESS_TOKEN || '',
  LINKEDIN_CLIENT_ID: e.LINKEDIN_CLIENT_ID || '',
  LINKEDIN_CLIENT_SECRET: e.LINKEDIN_CLIENT_SECRET || '',
  LINKEDIN_REFRESH_TOKEN: e.LINKEDIN_REFRESH_TOKEN || '',
  LINKEDIN_API_VERSION: e.LINKEDIN_API_VERSION || '202511',

  ANTHROPIC_API_KEY: e.ANTHROPIC_API_KEY || '',
  ANTHROPIC_MODEL: e.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
};

const DEFAULT_RULES = {
  trackResults: true,        // judge on cost per result (false = judge on cost per visit, e.g. TOF)
  trackingCheck: true,       // include in the intraday tracking/pixel check
  trackingMinSpend: 500,     // today's spend before a tracking alert can fire
  freqCap: 1.6,              // Meta 7-day ad frequency
  pauseMinSpend: 1500,       // 7-day ad spend before judging it for pausing
  pauseCPR: null,            // defaults to goals.cprRed, else 2.5 × goal
  minCTR: 0.01,              // link CTR floor
  lowCtrMinImpressions: 20000,
  minLiveAdsPerAdset: 2,
  minResultsToScale: 5,
  spendSpike: 1.5,           // yesterday spend vs 7-day average
  convDrop: 0.5,             // yesterday results below 50% of 7-day average
  paceOver: 1.05,            // projected month spend vs budget
  paceUnder: 0.85,
};

const PLATFORMS = ['meta', 'google', 'linkedin'];

function normalizeClient(c) {
  if (!c.id || !c.name) throw new Error('Every client in clients.json needs an "id" and a "name".');
  const platforms = {};
  PLATFORMS.forEach(p => { if (c.platforms && c.platforms[p]) platforms[p] = c.platforms[p]; });
  return {
    id: String(c.id),
    name: String(c.name),
    currency: c.currency || 'INR',
    timezone: c.timezone || env.DEFAULT_TIMEZONE,
    sample: !!c.sample,
    sampleSpendFactor: c.sampleSpendFactor || 1,
    resultLabel: c.resultLabel || 'results',
    resultUnit: c.resultUnit || 'result',
    goals: Object.assign({ cprGoal: null, cprRed: null, maxCostPerVisit: null, targetConvRate: null }, c.goals || {}),
    budgets: c.budgets || {},
    rules: Object.assign({}, DEFAULT_RULES, c.rules || {}),
    campaignRules: Array.isArray(c.campaignRules) ? c.campaignRules : [],
    platforms,
  };
}

/* ---------- Goals & budgets edited in the dashboard (data/targets.json) ----------
   Values typed into the dashboard override clients.json, so the team can change a
   goal or budget without a restart. A blank box falls back to clients.json. */

const TARGETS_FILE = path.join(ROOT, 'data', 'targets.json');
const GOAL_KEYS = ['cprGoal', 'cprRed'];
const BUDGET_KEYS = ['monthly', ...PLATFORMS];

let targets = {};
try { targets = JSON.parse(fs.readFileSync(TARGETS_FILE, 'utf8')); } catch (_) { /* none saved yet */ }

function applyTargets(c) {
  const base = c.base || (c.base = { goals: Object.assign({}, c.goals), budgets: Object.assign({}, c.budgets) });
  const t = targets[c.id] || {};
  c.goals = Object.assign({}, base.goals);
  c.budgets = Object.assign({}, base.budgets);
  GOAL_KEYS.forEach(k => { if (t.goals && t.goals[k] != null) c.goals[k] = t.goals[k]; });
  BUDGET_KEYS.forEach(k => { if (t.budgets && t.budgets[k] != null) c.budgets[k] = t.budgets[k]; });
  c.targetsUpdated = t.updatedAt ? { at: t.updatedAt, by: t.updatedBy } : null;
  return c;
}

// input: { goals: { cprGoal, cprRed }, budgets: { monthly, meta, ... } } – null/'' clears an override
function setTargets(id, input, user) {
  const c = getClient(id);
  if (!c) throw new Error('Unknown client');
  const clean = (keys, src) => {
    const out = {};
    keys.forEach(k => {
      const v = src && src[k];
      if (v === null || v === undefined || v === '') return;
      const n = Number(v);
      if (!isFinite(n) || n < 0 || n > 1e12) throw new Error(`"${k}" must be a positive number`);
      out[k] = n;
    });
    return out;
  };
  const goals = clean(GOAL_KEYS, input.goals);
  const budgets = clean(BUDGET_KEYS.filter(k => k === 'monthly' || c.platforms[k]), input.budgets);
  if (goals.cprGoal != null && goals.cprRed != null && goals.cprRed < goals.cprGoal) throw new Error('Red line must be at or above the goal');
  targets[id] = { goals, budgets, updatedAt: new Date().toISOString(), updatedBy: user || '' };
  fs.mkdirSync(path.dirname(TARGETS_FILE), { recursive: true });
  fs.writeFileSync(TARGETS_FILE + '.tmp', JSON.stringify(targets, null, 2));
  fs.renameSync(TARGETS_FILE + '.tmp', TARGETS_FILE);
  return applyTargets(c);
}

let loaded = null;
function load() {
  const real = path.join(ROOT, 'config', 'clients.json');
  const file = fs.existsSync(real) ? real : path.join(ROOT, 'config', 'clients.example.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  loaded = { file, clients: (raw.clients || []).map(normalizeClient).map(applyTargets) };
  return loaded;
}

function getClients() { return (loaded || load()).clients; }
function getClient(id) { return getClients().find(c => c.id === id) || null; }
function configFile() { return (loaded || load()).file; }

module.exports = { env, ROOT, PLATFORMS, DEFAULT_RULES, getClients, getClient, configFile, setTargets, reload: load };
