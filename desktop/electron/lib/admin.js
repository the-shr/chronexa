'use strict';

// Narrow configuration client. Chronexa has no separate admin application.
const settings = require('./settings');
const auth = require('./auth');
const { ReadCache } = require('./read-cache');
const { ByteCache } = require('./byte-cache');
const reads = new ReadCache();
auth.on('changed', () => { reads.clear(); imageCache.clear(); clipCache.clear(); avatarCache.clear(); avatarRequests.clear(); });

function base() { return settings.get().sync.serverUrl; }
function canManage() { return Boolean(auth.get().user?.canManageTrackingPolicy); }
function canView() { return canManage() || Boolean(auth.get().user?.canViewEmployeeTracking); }
function allowed(method, path) { return canManage() || (canView() && method === 'GET' && /^\/api\/agent\/admin\/(employees(?:\/|\?|$)|screenshots(?:\?|$)|recordings(?:\?|$))/.test(path)); }
const imageCache = new ByteCache(16 * 1024 * 1024, 80);
const clipCache = new ByteCache(32 * 1024 * 1024, 6);
const avatarCache = new Map();
const avatarRequests = new Map();

function request(method, body, path = '/api/agent/admin/policy') {
  if (!auth.isSignedIn() || !allowed(method, path)) return fetchRequest(method, body, path);
  if (method !== 'GET') { reads.clear(); return fetchRequest(method, body, path).finally(() => reads.clear()); }
  const key = JSON.stringify([base(), auth.get().token, path]);
  return reads.read(key, () => fetchRequest(method, body, path));
}
async function fetchRequest(method, body, path) {
  const accountToken = auth.get().token;
  if (!auth.isSignedIn()) throw new Error('Sign in to load configuration.');
  if (!allowed(method, path)) throw new Error('This account cannot access this resource.');
  let res;
  try {
    res = await fetch(`${base()}${path}`, {
      method,
      headers: { ...auth.authHeaders(), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error('The server took too long to respond. Try again.');
    throw error;
  }
  if (res.status === 401) throw new Error('Your account cannot manage tracking configuration.');
  const data = await res.json().catch(() => ({}));
  if (auth.get().token !== accountToken || !auth.isSignedIn()) throw new Error('Account changed. Please retry.');
  if (!res.ok) throw new Error(data.error || `Configuration request failed (${res.status}).`);
  return data;
}

module.exports = {
  clearReadCache() { reads.clear(); },
  init() {
    setTimeout(() => {
      if (canManage()) module.exports.policy({ force: true }).catch(() => {});
    }, 500);
  },
  policy() { return request('GET'); },
  updatePolicy(patch) { return request('PATCH', patch); },
  employees(period = 'month') { return request('GET', null, `/api/agent/admin/employees?period=${period === 'week' ? 'week' : 'month'}`); },
  previewRoles() {
    const actor = auth.get().user;
    if (!actor?.isSuperAdmin && !(actor?.roleKeys || []).includes('SUPER_ADMIN')) throw new Error('Super Admin only.');
    return request('GET', null, '/api/agent/admin/preview-roles');
  },
  // Month summary only (no sessions, no diagnostics). `known` is the client's cached revision.
  employee(id, month, known) { return request('GET', null, `/api/agent/admin/employees/${encodeURIComponent(id)}?lean=1&summary=1${month ? `&month=${encodeURIComponent(month)}` : ''}${known ? `&known=${encodeURIComponent(known)}` : ''}`); },
  employeeDay(id, day, cursor) { return request('GET', null, `/api/agent/admin/employees/${encodeURIComponent(id)}?lean=1&day=${encodeURIComponent(day)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`); },
  diagnostics(id) { return request('GET', null, `/api/agent/admin/employees/${encodeURIComponent(id)}/diagnostics`); },
  async avatar(id) {
    if (!auth.isSignedIn() || !canView()) throw new Error('Employee access required.');
    const key = `${auth.get().user?.id || auth.get().user?.email}:${String(id || '')}`;
    if (!id) return null;
    const cached = avatarCache.get(key);
    if (cached && cached.until > Date.now()) return cached.url;
    if (avatarRequests.has(key)) return avatarRequests.get(key);
    const pending = (async () => {
      const res = await fetch(`${base()}/api/agent/admin/employees/${encodeURIComponent(id)}/avatar`, { headers: auth.authHeaders(), signal: AbortSignal.timeout(15000) });
      const type = res.headers.get('content-type')?.split(';')[0];
      if (!res.ok || !['image/jpeg', 'image/png', 'image/webp'].includes(type)) return null;
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > 3 * 1024 * 1024) return null;
      return `data:${type};base64,${bytes.toString('base64')}`;
    })().then((url) => {
      if (avatarCache.size >= 150) avatarCache.delete(avatarCache.keys().next().value);
      avatarCache.set(key, { url, until: Date.now() + (url ? 300000 : 15000) });
      return url;
    }).finally(() => avatarRequests.delete(key));
    avatarRequests.set(key, pending);
    return pending;
  },
  screenshots({ userId = '', page = 1, pageSize = 24 } = {}) {
    const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    if (userId) params.set('userId', userId);
    return request('GET', null, `/api/agent/admin/screenshots?${params}`);
  },
  recordings({ userId = '', limit = 60 } = {}) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (userId) params.set('userId', userId);
    return request('GET', null, `/api/agent/admin/recordings?${params}`);
  },
  async image(input) {
    const id = typeof input === 'object' ? input.id : input;
    const thumbnail = typeof input === 'object' && input.thumbnail;
    if (!auth.isSignedIn() || !canView()) throw new Error('Employee access required.');
    const token = auth.get().token;
    const key = `${id || ''}:${thumbnail ? 'thumb' : 'original'}`;
    if (!key) return null;
    if (imageCache.has(key)) return imageCache.get(key);
    const res = await fetch(`${base()}/api/image/${encodeURIComponent(id)}${thumbnail ? '?thumbnail=1' : ''}`, { headers: auth.authHeaders(), signal: AbortSignal.timeout(30000) });
    if (!res.ok) return null;
    const data = `data:${res.headers.get('content-type') || 'image/jpeg'};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
    if (auth.get().token !== token || !auth.isSignedIn()) throw new Error('Account changed.');
    if (imageCache.size >= 80) imageCache.delete(imageCache.keys().next().value);
    imageCache.set(key, data);
    return data;
  },
  async clip(id) {
    if (!auth.isSignedIn() || !canView()) throw new Error('Employee access required.');
    const token = auth.get().token;
    const key = String(id || '');
    if (!key) return null;
    if (clipCache.has(key)) return clipCache.get(key);
    const res = await fetch(`${base()}/api/recording/${encodeURIComponent(key)}`, { headers: auth.authHeaders(), signal: AbortSignal.timeout(60000) });
    if (!res.ok) return null;
    const data = `data:${res.headers.get('content-type') || 'video/webm'};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
    if (auth.get().token !== token || !auth.isSignedIn()) throw new Error('Account changed.');
    if (clipCache.size >= 6) clipCache.delete(clipCache.keys().next().value);
    clipCache.set(key, data);
    return data;
  },
};
