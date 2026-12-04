import { useEffect } from 'react';

let pending = null;
export function refreshView() {
  if (pending) return pending;
  pending = Promise.resolve(window.api?.window?.clearReadCache?.()).then(() => {
    const work = [];
    window.dispatchEvent(new CustomEvent('chronexa-refresh', { detail: { waitUntil: promise => work.push(Promise.resolve(promise)) } }));
    return Promise.allSettled(work);
  }).finally(() => { pending = null; });
  return pending;
}
export function useViewRefresh(load) {
  useEffect(() => {
    const refresh = event => event.detail.waitUntil(Promise.resolve().then(load));
    window.addEventListener('chronexa-refresh', refresh);
    return () => window.removeEventListener('chronexa-refresh', refresh);
  }, [load]);
}
