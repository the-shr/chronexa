// View state that survives a genuine renderer reload (Ctrl+Shift+R, menu reload,
// crash recovery). sessionStorage is used on purpose: it outlives a reload but not
// an app restart, and it is per-window. Only navigation choices are kept (tab,
// selection, filters, scroll) -- never tokens, drafts or fetched data. The state is
// tagged with the account's user id and ignored when that id differs.
const KEY = 'chronexa:view-state:v1';
const MAX_TEXT = 80;
const BASE_TABS = ['tracker', 'tasks', 'activity', 'checkins', 'profile'];
const oneOf = (value, list) => list.includes(value) ? value : undefined;
const text = value => typeof value === 'string' && value.length <= MAX_TEXT ? value : undefined;
const month = value => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value) ? value : undefined;
const day = value => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value) ? value : undefined;
const number = value => Number.isFinite(value) && value >= 0 && value < 1e7 ? Math.round(value) : undefined;

// Each section lists the only fields it may hold; anything else is dropped on read and write.
const SECTIONS = {
  app: { tab: value => oneOf(value, [...BASE_TABS, 'employees', 'configuration']), scroll: number },
  checkins: { month, selected: day },
  employees: {
    period: value => oneOf(value, ['month', 'week']), section: value => oneOf(value, ['team', 'ranking']),
    search: text, status: value => oneOf(value, ['active', 'all', 'online', 'offline']),
    role: text, department: text, progress: value => oneOf(value, ['all', 'high', 'low']),
    userId: text, view: value => oneOf(value, ['time', 'screens', 'recordings', 'devices']), selectedDay: day,
  },
};
const storage = () => { try { return globalThis.sessionStorage || null; } catch { return null; } };
const accountId = account => { const id = account?.user?.id ?? account; return typeof id === 'string' || typeof id === 'number' ? String(id) : ''; };

function clean(raw) {
  const out = {};
  for (const [name, fields] of Object.entries(SECTIONS)) {
    const source = raw && typeof raw[name] === 'object' && raw[name] ? raw[name] : {};
    for (const [field, valid] of Object.entries(fields)) { const value = valid(source[field]); if (value !== undefined) (out[name] ||= {})[field] = value; }
  }
  return out;
}
export function readViewState(account) {
  const id = accountId(account), store = storage();
  if (!id || !store) return {};
  try {
    const saved = JSON.parse(store.getItem(KEY) || 'null');
    if (!saved) return {};
    if (saved.account !== id) { store.removeItem(KEY); return {}; }
    return clean(saved);
  } catch { return {}; }
}
export function saveViewState(account, section, values) {
  const id = accountId(account), store = storage();
  if (!id || !store || !SECTIONS[section]) return;
  try {
    const current = readViewState(id);
    store.setItem(KEY, JSON.stringify({ account: id, ...clean({ ...current, [section]: { ...current[section], ...values } }) }));
  } catch { /* storage full or blocked: losing view state is harmless */ }
}
export function clearViewState() { try { storage()?.removeItem(KEY); } catch { /* ignore */ } }
// Tabs this account may open. A saved tab outside this list falls back to the default.
export function allowedTabs(account) {
  const user = account?.user || {};
  return [...BASE_TABS, ...(user.canViewEmployeeTracking || user.canManageTrackingPolicy ? ['employees'] : []), ...(user.canManageTrackingPolicy ? ['configuration'] : [])];
}
export function restoreTab(account) {
  const tab = readViewState(account).app?.tab;
  return tab && allowedTabs(account).includes(tab) ? tab : 'tracker';
}
