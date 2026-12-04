// Only remote reads use this: local tracker ticks and uploads keep running.
export function pollWhileVisible(load, interval, { immediate = true } = {}) {
  let stopped = false;
  let pending = false;
  let lastAttempt = -Infinity;
  const poll = async () => {
    if (stopped || pending || document.visibilityState === 'hidden' || Date.now() - lastAttempt < 1000) return;
    pending = true;
    lastAttempt = Date.now();
    try { await load(); } catch { /* The loader owns its error display. */ }
    finally { pending = false; }
  };
  const timer = setInterval(poll, interval);
  document.addEventListener('visibilitychange', poll);
  window.addEventListener('focus', poll);
  if (immediate) poll();
  return () => {
    stopped = true;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', poll);
    window.removeEventListener('focus', poll);
  };
}
