import { useCallback, useEffect, useRef, useState } from 'react';
import { createAttendanceState } from './attendance-state.js';

export function useAttendance({ accountKey, read, write, subscribe, view }) {
  const [attendance, setAttendance] = useState(null);
  const current = useRef(null);
  useEffect(() => {
    setAttendance(null);
    if (!accountKey) return;
    const state = createAttendanceState({ read, write, onChange: setAttendance });
    current.current = state;
    const refresh = () => {
      if (document.visibilityState !== 'hidden') state.refresh().catch(() => {});
    };
    const unsubscribe = subscribe?.(data => state.receive(data));
    const invalidate = () => state.receive({ unavailable: true, invalidated: true });
    window.addEventListener('chronexa-attendance-invalidated', invalidate);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('chronexa-active', refresh);
    document.addEventListener('visibilitychange', refresh);
    refresh();
    return () => {
      state.dispose();
      if (current.current === state) current.current = null;
      unsubscribe?.();
      window.removeEventListener('chronexa-attendance-invalidated', invalidate);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('chronexa-active', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [accountKey, read, write, subscribe]);
  useEffect(() => {
    if (view === 'checkins') current.current?.refresh().catch(() => {});
  }, [accountKey, view]);
  const refreshAttendance = useCallback(() => current.current?.refresh({ force: true }) || Promise.resolve(null), []);
  const checkIn = useCallback(() => current.current?.checkIn() || Promise.reject(new Error('Sign in to check in.')), []);
  const receiveAttendance = useCallback(data => current.current?.receive(data), []);
  return { attendance, refreshAttendance, checkIn, receiveAttendance };
}
