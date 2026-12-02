// Persists alert resolutions and the growth tracker in data/state.json

const fs = require('fs');
const path = require('path');
const { ROOT } = require('./config');

const DIR = path.join(ROOT, 'data');
const FILE = path.join(DIR, 'state.json');
const RESOLVE_DAYS = 7; // a resolved alert re-opens after 7 days if it is still firing

let state = { resolved: {}, tracker: [] };
try { state = Object.assign(state, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (_) { /* first run */ }

function save() {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, FILE);
}

function isResolved(id) {
  const r = state.resolved[id];
  return !!(r && Date.now() - Date.parse(r.at) < RESOLVE_DAYS * 864e5);
}

function resolve(id, user, alert) {
  state.resolved[id] = { at: new Date().toISOString(), by: user, title: alert && alert.title, where: alert && alert.where };
  state.tracker.filter(t => t.id === id && t.status !== 'Done').forEach(t => { t.status = 'Done'; t.updatedAt = new Date().toISOString(); });
  save();
}

function reopen(id) { delete state.resolved[id]; save(); }

function track(id, user, alert) {
  if (state.tracker.some(t => t.id === id && t.status !== 'Done')) return;
  const a = alert || {};
  state.tracker.unshift({
    id, clientId: a.clientId, clientName: a.clientName, title: a.title, where: a.where, evidence: a.evidence,
    action: a.action, severity: a.severity, status: 'In progress', by: user, createdAt: new Date().toISOString(),
  });
  state.tracker = state.tracker.slice(0, 500);
  save();
}

function setTrackerStatus(id, status) {
  state.tracker.filter(t => t.id === id).forEach(t => { t.status = status; t.updatedAt = new Date().toISOString(); });
  save();
}

function tracker(clientId) { return state.tracker.filter(t => !clientId || clientId === 'all' || t.clientId === clientId); }
function resolvedList() { return state.resolved; }

module.exports = { isResolved, resolve, reopen, track, setTrackerStatus, tracker, resolvedList };
