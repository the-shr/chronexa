import { useCallback, useEffect, useRef, useState } from 'react';
import { pollWhileVisible } from './visible-poll.js';
import { useViewRefresh } from './view-refresh.js';

export function usePolicy() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    setLoading(true);
    try { setData(await window.api.configuration.get()); setError(null); }
    catch (err) { setError(err); }
    finally { setLoading(false); }
  }, []);
  useViewRefresh(reload);

  useEffect(() => {
    return pollWhileVisible(reload, 5 * 60000);
  }, [reload]);

  const save = useCallback(async (patch) => {
    const result = await window.api.configuration.update(patch);
    setData((current) => {
      if (!current) return current;
      if (result.user) return { ...current, employees: current.employees.map((employee) => employee.id === result.user.id ? { ...employee, ...result.user } : employee) };
      return { ...current, ...result, policy: result.policy || current.policy };
    });
    return result;
  }, []);

  return {
    data,
    error,
    loading,
    reload,
    policy: data?.policy || null,
    employees: data?.employees || [],
    estimatedDailyBytes: data?.estimatedDailyBytes || 0,
    save,
  };
}

function useAdminRead(loader, deps = [], enabled = true) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const request = useRef(0);
  const reload = useCallback(async (options) => {
    if (!enabled) return;
    const id = ++request.current;
    setLoading(true);
    try {
      const next = await loader(options);
      if (id === request.current) { setData(next); setError(null); }
    } catch (err) {
      if (id === request.current) setError(err);
    } finally {
      if (id === request.current) setLoading(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, enabled]);
  useViewRefresh(reload);
  useEffect(() => {
    setData(null); setError(null);
    if (enabled) reload();
    else setLoading(false);
    return () => { request.current += 1; };
  }, [enabled, reload]);
  return { data, error, loading, reload };
}

export function useRoster(period = 'month') {
  const result = useAdminRead(() => window.api.admin.employees(period), [period]);
  useEffect(() => pollWhileVisible(result.reload, 60000, { immediate: false }), [result.reload]);
  return { ...result, users: result.data?.users || [] };
}

// Month summaries keyed by employee+month. A cached entry is revalidated with
// its server revision, so an unchanged month costs a tiny reply, not a reload.
const monthCache = new Map();
const MONTH_CACHE_LIMIT = 24;
const PAST_MONTH_RECHECK_MS = 5 * 60000;
const dhakaMonth = () => new Date(Date.now() + 21600000).toISOString().slice(0, 7);
export function clearEmployeeCache() { monthCache.clear(); }

export function useEmployee(id, month) {
  const result = useAdminRead(async (options) => {
    const key = `${id}:${month}`;
    const cached = monthCache.get(key);
    if (cached && options?.soft && month < dhakaMonth() && Date.now() - cached.checkedAt < PAST_MONTH_RECHECK_MS) return cached.data;
    let data = await window.api.admin.employee(id, month, cached?.data?.revision);
    if (data?.notModified) {
      if (cached) { cached.checkedAt = Date.now(); return cached.data; }
      data = await window.api.admin.employee(id, month);
    }
    if (data?.revision) {
      if (monthCache.size >= MONTH_CACHE_LIMIT) monthCache.delete(monthCache.keys().next().value);
      monthCache.set(key, { data, checkedAt: Date.now() });
    }
    return data;
  }, [id, month], Boolean(id));
  useEffect(() => { if (!id) return; return pollWhileVisible(() => result.reload({ soft: true }), 60000, { immediate: false }); }, [id, result.reload]);
  return result;
}

/**
 * Sessions for one selected day, loaded on demand and paged. `revision` is the
 * month summary revision: when it changes the day is fetched again. A server
 * that predates paging sends the month's sessions inline; those are used as is.
 */
export function useEmployeeDay(id, day, { revision, enabled = true, inline = null } = {}) {
  const empty = { rows: [], next: null, total: 0, loading: false, error: null };
  const [state, setState] = useState(empty);
  const request = useRef(0);
  const shown = useRef('');
  const inlineMode = Boolean(inline);
  const fetchPage = useCallback(async (cursor, append) => {
    const ticket = ++request.current;
    const key = `${id}:${day}`;
    // A background refresh of the same day keeps its rows visible while loading.
    const keep = append || shown.current === key;
    setState((current) => ({ ...(keep ? current : empty), loading: true, error: null }));
    try {
      const page = await window.api.admin.employeeDay(id, day, cursor);
      if (ticket !== request.current) return;
      shown.current = key;
      setState((current) => ({ rows: append ? [...current.rows, ...(page.sessions || [])] : page.sessions || [], next: page.nextCursor ?? null, total: page.total ?? 0, loading: false, error: null }));
    } catch (error) {
      if (ticket === request.current) setState((current) => ({ ...current, loading: false, error }));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, day]);
  useEffect(() => {
    request.current += 1;
    if (!id || !day || !enabled || inlineMode) { shown.current = ''; setState((current) => current.rows.length || current.loading || current.error ? empty : current); return undefined; }
    fetchPage(null, false);
    return () => { request.current += 1; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, day, enabled, revision, inlineMode, fetchPage]);
  const reload = useCallback(() => fetchPage(null, false), [fetchPage]);
  const more = useCallback(() => state.next ? fetchPage(state.next, true) : undefined, [fetchPage, state.next]);
  if (inline) return { ...empty, rows: inline, total: inline.length, reload, more };
  return { ...state, reload, more };
}

/** Device health reports, requested only while the Devices view is open. */
export function useDeviceDiagnostics(id, enabled = true) {
  return useAdminRead(() => window.api.admin.diagnostics(id), [id], Boolean(id) && enabled);
}

export function useScreenshots(userId, page = 1, enabled = true) {
  const result = useAdminRead(() => window.api.admin.screenshots({ userId, page, pageSize: 24 }), [userId, page], Boolean(userId) && enabled);
  return { ...result, rows: result.data?.screenshots || [], total: result.data?.total || 0, pageSize: result.data?.pageSize || 24 };
}

export function useRecordings(userId, enabled = true) {
  const result = useAdminRead(() => window.api.admin.recordings({ userId, limit: 80 }), [userId], Boolean(userId) && enabled);
  return { ...result, rows: result.data?.recordings || [] };
}

export function useImage(id, thumbnail = false) {
  const [url, setUrl] = useState(null);
  useEffect(() => { let live = true; window.api.admin.image(id, thumbnail).then((value) => live && setUrl(value)).catch(() => live && setUrl(null)); return () => { live = false; }; }, [id, thumbnail]);
  return url;
}

export function useClip(id) {
  const [url, setUrl] = useState(null);
  useEffect(() => { let live = true; if (id) window.api.admin.clip(id).then((value) => live && setUrl(value)).catch(() => live && setUrl(null)); return () => { live = false; }; }, [id]);
  return url;
}
