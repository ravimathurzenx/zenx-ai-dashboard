// Fetches, caches and normalises data from every platform for a client.

const { env } = require('./config');
const { todayIn } = require('./util');
const connectors = {
  meta: require('./connectors/meta'),
  google: require('./connectors/google'),
  linkedin: require('./connectors/linkedin'),
};
const sample = require('./connectors/sample');

const cache = new Map();
const status = {}; // status[clientId][platform] = { mode, ok, error, updatedAt }

function modeFor(client, platform) {
  const pc = client.platforms[platform];
  if (!pc) return null;
  if (client.sample || pc.sample) return 'sample';
  return connectors[platform].configured(pc) ? 'live' : 'not_connected';
}

function setStatus(clientId, platform, s) {
  status[clientId] = status[clientId] || {};
  status[clientId][platform] = Object.assign({ updatedAt: new Date().toISOString() }, s);
}

function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && hit.promise) return hit.promise;
  if (hit && Date.now() - hit.t < ttl) return Promise.resolve(hit.value);
  const promise = Promise.resolve().then(fn).then(value => {
    cache.set(key, { t: Date.now(), value });
    return value;
  }, err => {
    if (hit && hit.value !== undefined) cache.set(key, hit); else cache.delete(key);
    throw err;
  });
  cache.set(key, { t: hit ? hit.t : 0, value: hit ? hit.value : undefined, promise });
  return promise;
}

async function perPlatform(client, kind, from, to) {
  const out = {};
  await Promise.all(Object.keys(client.platforms).map(async p => {
    const mode = modeFor(client, p);
    if (mode === 'not_connected') {
      setStatus(client.id, p, { mode, ok: false, error: 'API credentials or account ID missing – see Settings.' });
      return;
    }
    const today = todayIn(client.timezone);
    const ttl = kind === 'extras' || to >= today ? env.LIVE_TTL_MS : env.HIST_TTL_MS;
    try {
      out[p] = await cached(`${kind}|${client.id}|${p}|${from || ''}|${to || ''}`, ttl, () => {
        if (mode === 'sample') return kind === 'rows' ? sample.fetchRows(client, p, from, to) : sample.fetchExtras(client, p);
        const pc = client.platforms[p];
        return kind === 'rows' ? connectors[p].fetchRows(client, pc, from, to) : connectors[p].fetchExtras(client, pc);
      });
      setStatus(client.id, p, { mode, ok: true });
    } catch (err) {
      console.error(`[${client.id}/${p}] ${kind} failed:`, err.message);
      setStatus(client.id, p, { mode, ok: false, error: err.message });
    }
  }));
  return out;
}

async function getRows(client, from, to) {
  const byPlatform = await perPlatform(client, 'rows', from, to);
  return Object.values(byPlatform).flat();
}

async function getExtras(client) {
  const byPlatform = await perPlatform(client, 'extras');
  const merged = { frequency: {}, problems: [], adsets: [] };
  Object.values(byPlatform).forEach(x => {
    Object.assign(merged.frequency, x.frequency || {});
    merged.problems.push(...(x.problems || []));
    merged.adsets.push(...(x.adsets || []));
  });
  return merged;
}

function statusFor(clientId) { return status[clientId] || {}; }
function clearCache() { cache.clear(); }

async function testConnection(client, platform) {
  const mode = modeFor(client, platform);
  if (mode === 'sample') return { ok: true, message: 'Sample data (no API call)' };
  if (mode === 'not_connected') return { ok: false, message: 'Credentials or account ID missing' };
  try { return { ok: true, message: await connectors[platform].test(client.platforms[platform]) }; }
  catch (err) { return { ok: false, message: err.message }; }
}

module.exports = { getRows, getExtras, statusFor, clearCache, modeFor, testConnection, connectors };
