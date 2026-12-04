// Attendance is read on user/lifecycle events, never on a repeating timer.
// Each instance belongs to one signed-in account and is disposed on sign-out.
export function createAttendanceState({ read, write, onChange, now = Date.now }) {
  let value = null;
  let pending = null;
  let pendingWrite = null;
  let revision = 0;
  let disposed = false;
  let lastReadAt = -Infinity;
  const publish = data => { value = data; onChange(data); return data; };
  function receive(data) {
    if (disposed) return;
    revision++;
    pending = null;
    lastReadAt = now();
    return publish(data);
  }
  function refresh({ force = false } = {}) {
    if (disposed) return Promise.resolve(null);
    if (pendingWrite) return pendingWrite;
    if (pending) return pending;
    if (!force && now() - lastReadAt < 30000) return Promise.resolve(value);
    const version = revision;
    lastReadAt = now();
    const request = Promise.resolve().then(() => read({ force })).then(data => {
      if (disposed || version !== revision) return value;
      return publish(data);
    }).catch(error => {
      if (!disposed && version === revision) {
        lastReadAt = -Infinity;
        publish({ ...value, unavailable: true });
      }
      throw error;
    }).finally(() => { if (pending === request) pending = null; });
    pending = request;
    return request;
  }
  function checkIn() {
    if (disposed) return Promise.reject(new Error('Account changed. Please retry.'));
    if (pendingWrite) return pendingWrite;
    const version = ++revision;
    pending = null;
    const request = Promise.resolve().then(write).then(data => {
      if (disposed) throw new Error('Account changed. Please retry.');
      // A native attendance notification may already have published this result.
      if (version === revision) receive(data);
      return data;
    }).finally(() => { if (pendingWrite === request) pendingWrite = null; });
    pendingWrite = request;
    return request;
  }
  return { refresh, checkIn, receive, dispose() { disposed = true; revision++; pending = null; } };
}
