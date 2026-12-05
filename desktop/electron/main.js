'use strict';

const { app, ipcMain, shell, dialog, powerMonitor, Notification } = require('electron');

const settings = require('./lib/settings');
const auth = require('./lib/auth');
const db = require('./lib/db');
const tracker = require('./lib/tracker');
const tasks = require('./lib/tasks');
const profile = require('./lib/profile');
const admin = require('./lib/admin');
const recorder = require('./lib/recorder');
const policy = require('./lib/policy');
const sync = require('./lib/sync');
const updater = require('./lib/updater');
const updatePolicy = require('./lib/update-policy');
const windows = require('./lib/windows');
const tray = require('./lib/tray');
const paths = require('./lib/paths');
const log = require('./lib/log');
const diagnostics = require('./lib/diagnostics');
const { createAttendanceCache } = require('./lib/attendance-cache.cjs');
const { takeRecoveries } = require('./lib/jsonstore');

// A second instance would double-count time and fight over the data files.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let quitting = false;
let attendanceCache;
let attendanceProof;
let attendanceRevision = 0;
let todayRequest;
let lastTodayRequestAt = 0;
let trackingAccount;
process.on('uncaughtExceptionMonitor', error => { diagnostics.record('app',false,error); diagnostics.stop(); });

// One failed startup step must not stop the steps after it. Before this, any
// throw during bootstrap skipped the update check and left the window on
// "Checking for updates…" at every launch, with nothing logged.
const startupFailures = [];
// Read-only fact for the UI: without the db step nothing can be recorded, and the user must be told.
let localStorageFailed = false;
let updatePolicyStarted = null;
function step(name, fn) {
  try { return fn(); } catch (error) { startupFailures.push(name); if (name === 'db') localStorageFailed = true; log.error(`startup: ${name} failed`, error); return undefined; }
}
function startUpdatePolicy() {
  if (!updatePolicyStarted) updatePolicyStarted = updatePolicy.start();
  return updatePolicyStarted;
}
function reportStartupProblems() {
  for (const item of takeRecoveries()) {
    log.warn('storage: damaged local data set aside', item.file, item.kept.join(', '));
    diagnostics.record('app', false, 'Recovered damaged local data');
  }
  for (const name of startupFailures.splice(0)) diagnostics.record('app', false, `Startup step ${name} failed`);
}
app.on('web-contents-created', (_event, contents) => {
  contents.on('render-process-gone', () => diagnostics.record('app',false,'Renderer crashed'));
});

/* ------------------------------- bootstrap ------------------------------ */

app.whenReady().then(() => {
  settings.init();
  updatePolicy.init({ onInstall: () => updater.install({ beforeInstall: saveBeforeUpdate }), canInstallAutomatically: () => auth.isSignedIn() });
  step('auth', () => auth.init());
  step('attendance', () => { attendanceProof = createAttendanceCache({
    onInvalidated: reason => {
      attendanceRevision++; attendanceCache = null;
      windows.broadcast('attendance:invalidated', { reason });
    },
    onObserved: data => { attendanceRevision++; attendanceCache = { data, at: Date.now() }; windows.broadcast('attendance:changed', data); },
  }); });
  tasks.on('attendance-state', data => {
    if (attendanceProof?.observe(auth.get().token, settings.get().work, data)) attendanceRevision++;
  });
  tasks.on('attendance-denied', () => attendanceProof?.clear('access-denied'));
  step('db', () => db.init());
  step('tasks', () => tasks.init());
  step('profile', () => profile.init());
  step('admin', () => admin.init());
  step('recorder', () => recorder.init());
  step('policy', () => policy.init());
  step('diagnostics', () => diagnostics.start({app,auth,settings,tracker,db}));
  reportStartupProblems();

  windows.createMainWindow({ onCloseRequest: handleMainClose });
  step('tray', () => { tray.create({
    onStart: () => { if (!updatePolicy.snapshot().blocked) ensureCheckedIn().then(() => tracker.start()).catch(() => windows.createMainWindow({ onCloseRequest: handleMainClose })); },
    onPause: () => tracker.pause(),
    onResume: () => { if (!updatePolicy.snapshot().blocked) ensureCheckedIn().then(() => tracker.resume()).catch(() => windows.createMainWindow({ onCloseRequest: handleMainClose })); },
    onStop: () => tracker.stop('tray'),
    onShow: () => windows.createMainWindow({ onCloseRequest: handleMainClose }),
    onQuit: () => quitApp(),
  });
  tray.update(tracker.snapshot(), { blocked: updatePolicy.snapshot().blocked }); });

  step('tracker events', () => wireTracker());
  step('system events', () => wireSystemEvents());
  step('launch on login', () => applyLaunchOnLogin());
  let syncSettings = JSON.stringify(settings.get().sync);
  settings.onChange(() => {
    if (auth.isSignedIn()) attendanceProof?.get(auth.get().token, settings.get().work);
    windows.broadcast('settings:changed', settings.publicView());
    windows.updateOverlay(tracker.snapshot());
    applyLaunchOnLogin();
    const nextSyncSettings = JSON.stringify(settings.get().sync);
    if (nextSyncSettings !== syncSettings) { syncSettings = nextSyncSettings; sync.start(); }
    updatePolicy.preferencesChanged();
  });

  sync.on('status', (status) => { if(status.ok)diagnostics.record('sync',true); windows.broadcast('sync:status', status); });
  updater.on('status', (status) => windows.broadcast('app:update-status', status));
  updatePolicy.on('changed', (policy) => {
    if (policy.blocked && tracker.state !== 'stopped') { tracker.stop('update-required'); db.flush(); }
    windows.broadcast('app:release-policy', policy);
    tray.update(tracker.snapshot(), { blocked: policy.blocked });
  });
  step('sync', () => sync.start());
  // Routine policy and today-state travel with the task workspace sync.

  tasks.on('changed', (list) => windows.broadcast('tasks:changed', list));
  tasks.on('workspace-state', workspace => {
    policy.apply(workspace.policy);
    if (workspace.today) { tracker.remoteToday = workspace.today; lastTodayRequestAt = Date.now(); }
  });
  step('task sync', () => tasks.start());

  // A rejected token used to be a log line and nothing else; the employee saw
  // a dashboard that had quietly stopped syncing.
  auth.on('changed', (status) => {
    const token = status.signedIn ? auth.get().token : null;
    if (token !== trackingAccount) {
      tracker.captureEpoch++;
      trackingAccount = token;
      attendanceCache = null;
      attendanceProof?.clear();
      attendanceRevision++;
      todayRequest = null;
      lastTodayRequestAt = 0;
      tracker.remoteToday = null;
      if (token) refreshTrackedToday();
    }
    if (!status.signedIn && tracker.state !== 'stopped') tracker.stop('signed-out');
    windows.broadcast('account:changed', status);
    if (status.signedIn) updatePolicy.preferencesChanged();
  });
  trackingAccount = auth.isSignedIn() ? auth.get().token : null;
  step('today', () => refreshTrackedToday());
  app.on('browser-window-focus', refreshTrackedToday);
  // Focus still permits a fresh read; the periodic workspace sync owns refresh.

  profile.on('changed', (p) => windows.broadcast('profile:changed', p));
  step('profile refresh', () => profile.refresh().catch(() => {}));
  // A task ticked offline only reaches the server on the next sync; pull the
  // authoritative list straight after so the two cannot drift.
  sync.on('status', (status) => {
    if (status.uploadedTasks > 0) tasks.refresh().catch(() => {});
  });

  // Admins are not tracked -- they run this build to watch the team, and
  // auto-starting a session for them would put phantom hours in the reports.
  reportStartupProblems();
  startUpdatePolicy().then(() => {
    if (!updatePolicy.snapshot().blocked && auth.isSignedIn() && settings.get().general.startTrackingOnLaunch) ensureCheckedIn().then(() => tracker.start()).catch(() => {});
  }).catch((error) => log.warn('update policy:', error.message));

  log.info('app: ready, data dir =', paths.root());
}).catch((error) => {
  // Last resort: show the window and still run the update check, so the
  // screen offers Retry/Sign out instead of waiting forever.
  log.error('startup: failed', error);
  try { windows.createMainWindow({ onCloseRequest: handleMainClose }); } catch { /* logged above */ }
  startUpdatePolicy().catch((err) => log.warn('update policy:', err.message));
});

app.on('window-all-closed', () => {
  // Tray-resident app: closing the window is not quitting.
  if (process.platform !== 'darwin' && !settings.get().general.minimizeToTray) quitApp();
});

app.on('second-instance', () => windows.createMainWindow({ onCloseRequest: handleMainClose }));
app.on('activate', () => windows.createMainWindow({ onCloseRequest: handleMainClose }));

app.on('before-quit', () => {
  quitting = true;
  if (tracker.state !== 'stopped') tracker.stop('app-quit');
  recorder.stop();
  updatePolicy.stop();
  diagnostics.stop();
  db.flush();
});

function quitApp() {
  quitting = true;
  app.quit();
}

async function saveBeforeUpdate() {
  if (tracker.state !== 'stopped') tracker.stop('app-update');
  db.flush();
  await Promise.race([sync.run().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 5000))]);
  db.flush();
}

function handleMainClose() {
  if (quitting) return 'close';
  return settings.get().general.minimizeToTray ? 'hide' : 'close';
}

/* --------------------------- tracker <-> UI glue ------------------------ */

function wireTracker() {
  // Recording follows the tracker: it runs only while someone is actually
  // working, and stops the moment they pause, go idle or stop. Driven off the
  // state snapshot so every path into and out of running is covered, including
  // the automatic idle pause.
  let recordingFor = null;
  tracker.on('state', (snapshot) => {
    const working = snapshot.state === 'running' && snapshot.idlePhase === 'active';
    const id = snapshot.session?.id || null;

    if (working && id && id !== recordingFor) {
      recorder.start(id);
      recordingFor = id;
    } else if (!working && recordingFor) {
      recorder.stop();
      recordingFor = null;
    }
  });

  recorder.on('clip', (row) => {
    db.addRecording(row);
    db.enqueue({ id: `recording:${row.id}`, type: 'recording', payload: { id: row.id } });
  });

  tracker.on('state', (snapshot) => {
    if (snapshot.idlePhase !== 'idle' && snapshot.idlePhase !== 'warning') windows.closeIdleWindow();
    windows.updateOverlay(snapshot);
    windows.broadcast('tracker:state', snapshot);
    tray.update(snapshot, { blocked: updatePolicy.snapshot().blocked });
  });

  tracker.on('idle-resolved', () => {
    if (Notification.isSupported()) new Notification({ title: 'Chronexa', body: 'Tracking resumed', silent: true }).show();
  });

  tracker.on('idle-returned', () => { windows.openIdleWindow('resume'); });

  tracker.on('idle-warning', (payload) => {
    windows.openIdleWindow();
    // The window may still be loading; resend once it is ready to receive.
    const send = () => windows.broadcast('tracker:idle-warning', payload);
    send();
    const win = windows.getIdleWindow();
    if (win && win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
    setTimeout(() => { if (tracker.idlePhase === 'warning') send(); }, 400);
  });

  tracker.on('idle-warning-close', () => {
    windows.broadcast('tracker:idle-warning-close', null);
    windows.closeIdleWindow();
  });

  tracker.on('stopped', ({ session, reason }) => {
    windows.closeIdleWindow();
    sync.run().catch((err) => log.warn('sync after stop', err.message));
    if (reason === 'idle-timeout') {
      log.info('tracker: auto-stopped after idle', session.id);
    }
  });

  // Deliberately no 'screenshot' relay: nothing about capture reaches the UI.
}

function wireSystemEvents() {
  // Treat lock/sleep as an immediate hard idle: no one is at the machine.
  const hardStop = (reason) => () => {
    if (tracker.state === 'running' && settings.get().idle.enabled) {
      log.info('system:', reason);
      tracker.stop(reason);
    }
  };
  powerMonitor.on('lock-screen', hardStop('screen-locked'));
  powerMonitor.on('suspend', hardStop('system-suspended'));
  powerMonitor.on('shutdown', () => {
    if (tracker.state !== 'stopped') tracker.stop('system-shutdown');
    db.flush();
  });
}

function applyLaunchOnLogin() {
  if (!app.isPackaged) return; // dev builds would register the electron binary
  const { launchOnLogin } = settings.get().general;
  app.setLoginItemSettings({ openAtLogin: launchOnLogin, openAsHidden: true });
}

/* --------------------------------- IPC ---------------------------------- */

const handle = (channel, fn) => ipcMain.handle(channel, (_event, payload) => {
  if (!updatePolicy.allowsChannel(channel)) updatePolicy.assertAllowed();
  return fn(payload);
});

handle('tracker:start', async (opts = {}) => {
  if (opts.taskId) {
    const task = tasks.get(String(opts.taskId));
    if (!task || task.status !== 'open') throw new Error('Choose an open task assigned to this account.');
    await ensureCheckedIn();
    return tracker.start({ taskId: task.id, taskNote: task.title });
  }
  await ensureCheckedIn();
  return tracker.start({ taskNote: String(opts.taskNote || '').slice(0, 200) });
});
handle('tracker:pause', () => tracker.pause());
handle('tracker:resume', async () => { await ensureCheckedIn(); return tracker.resume(); });
handle('tracker:stop', (reason) => tracker.stop(reason || 'manual'));
handle('tracker:snapshot', () => tracker.snapshot());
handle('overlay:expand', (expanded) => windows.setOverlayExpanded(expanded));
handle('overlay:hide', () => windows.hideOverlay());
handle('overlay:drag', (phase) => windows.dragOverlay(phase));
handle('tracker:acknowledge-idle', () => {
  const snapshot = tracker.acknowledgeIdle();
  windows.closeIdleWindow();
  return snapshot;
});

handle('settings:get', () => settings.publicView());
handle('settings:set', (patch) => settings.setFromRenderer(patch));

// Sessions reach the renderer without their capture counts: the agent UI has
// no screenshot surface and must not hint at one.
handle('history:sessions', (opts) =>
  db.listSessions(opts || {}).map(({ screenshotCount, ...session }) => session),
);
handle('history:daily', (days) => db.dailyTotals(days || 7, { work: settings.get().work }));

handle('tasks:list', () => tasks.list());
handle('window:clear-read-cache', () => admin.clearReadCache());
handle('tasks:detail', id => tasks.detail(id));
handle('tasks:refresh', () => tasks.refresh());
handle('tasks:load-history', () => tasks.loadHistory());
handle('tasks:set-status', ({ id, status, details }) => tasks.setStatus(id, status, details));
handle('tasks:add-comment', ({ id, body }) => tasks.addComment(id, body));

handle('attendance:today', (options) => attendanceRequest('GET', '', { force: options?.force === true }));
handle('attendance:month', (month) => attendanceRequest('GET', month));
handle('attendance:check-in', () => attendanceRequest('POST'));

function coveredAttendance(data, work) {
  return require('./lib/check-ins-core.cjs').checkInState(data.recentPunches || data.punches || [], work).covered;
}

async function attendanceRequest(method, month = '', { force = false } = {}) {
  if (!auth.isSignedIn()) throw new Error('Sign in to check in.');
  if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Invalid month.');
  const token = auth.get().token;
  const work = structuredClone(settings.get().work);
  const confirmed = !month && !force && attendanceProof?.get(token, work);
  if (confirmed) return confirmed;
  const requestRevision = method === 'POST' ? ++attendanceRevision : attendanceRevision;
  if (method === 'GET' && !month && !force && token === trackingAccount && attendanceCache && Date.now() - attendanceCache.at < 5000) {
    return attendanceCache.data;
  }
  const url = `${settings.get().sync.serverUrl}/api/agent/attendance${month ? `?month=${month}` : ''}`;
  const res = await fetch(url, { method, headers: auth.authHeaders(), signal: AbortSignal.timeout(15000) });
  const data = await res.json().catch(() => ({}));
  if (token !== auth.get().token || !auth.isSignedIn()) throw new Error('Account changed. Please retry.');
  if (res.status === 401) { auth.markExpired('attendance request refused'); throw new Error('Your session has expired.'); }
  if (!res.ok) throw new Error(data.error || `Attendance failed (${res.status})`);
  if (!month && requestRevision !== attendanceRevision) {
    const newer = attendanceProof?.get(token, settings.get().work);
    if (newer) return newer;
    throw new Error('Attendance changed while verifying. Please try again.');
  }
  if (!month && token === trackingAccount && requestRevision === attendanceRevision) {
    // A GET started before/during this check-in must not publish older punches.
    if (method === 'POST') attendanceRevision++;
    attendanceCache = { data, at: Date.now() };
    const confirmed = attendanceProof?.save(token, work, data);
    if (attendanceProof && data?.cache && !confirmed && coveredAttendance(data, work)) throw new Error('Could not verify fresh attendance. Check your device clock and try again.');
    if (confirmed && method !== 'POST') attendanceRevision++;
    windows.broadcast('attendance:changed', data);
  }
  return data;
}

async function ensureCheckedIn() {
  if (!auth.isSignedIn()) throw new Error('Sign in to check in.');
  const token = auth.get().token;
  const { checkInState } = require('./lib/check-ins-core.cjs');
  const covered = data => checkInState(data.recentPunches || data.punches || [], settings.get().work).covered;
  if (attendanceProof?.get(token, settings.get().work)) return;
  const data = await attendanceRequest('GET');
  if (!auth.isSignedIn() || auth.get().token !== token) throw new Error('Account changed. Please retry.');
  if (!covered(data)) {
    throw new Error('Check in for this duty period before starting or resuming work.');
  }
}

function refreshTrackedToday() {
  const token = trackingAccount;
  if (!token || todayRequest || Date.now() - lastTodayRequestAt < 15000 || updatePolicy.snapshot().blocked) return;
  lastTodayRequestAt = Date.now();
  const url = `${settings.get().sync.serverUrl}/api/agent/activity?scope=today`;
  const pending = fetch(url, { headers: auth.authHeaders(), signal: AbortSignal.timeout(12000) })
    .then(res => res.ok ? res.json() : null)
    .then(data => {
      if (token !== trackingAccount || !data?.date || !Array.isArray(data.sessions)) return;
      tracker.remoteToday = data;
      tracker.emitState();
    })
    .catch(() => {})
    .finally(() => { if (todayRequest === pending) todayRequest = null; });
  todayRequest = pending;
}

handle('account:get', () => auth.status());
handle('account:login', async (creds) => {
  const user = await auth.login(creds);
  sync.start();
  // Pull the organisation policy before the first session so it never runs on
  // stale local settings.
  if (updatePolicy.snapshot().blocked) return user;
  await Promise.all([policy.refresh().catch(() => {}), tasks.refresh().catch(() => {})]);
  profile.refresh().catch(() => {});
  return user;
});
handle('account:logout', () => {
  if (tracker.state !== 'stopped') tracker.stop('signed-out');
  auth.logout();
  return true;
});

handle('profile:get', () => profile.get());
handle('profile:refresh', () => profile.refresh());
handle('profile:update', (patch) => profile.update(patch || {}));
handle('profile:change-password', (body) => profile.changePassword(body || {}));
handle('profile:remove-avatar', () => profile.removeAvatar());

// The renderer has no filesystem access, so the picker and the read both
// happen here and only the result crosses the bridge.
handle('profile:pick-avatar', async () => {
  const result = await dialog.showOpenDialog(windows.getMainWindow(), {
    title: 'Choose a profile picture',
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp'] }],
  });
  if (result.canceled || !result.filePaths.length) return { cancelled: true };

  const file = result.filePaths[0];
  const bytes = require('node:fs').readFileSync(file);
  if (bytes.length > 3 * 1024 * 1024) throw new Error('That picture is too large. Keep it under 3 MB.');
  return profile.setAvatar(bytes, require('node:path').basename(file));
});

handle('configuration:get', () => admin.policy());
handle('configuration:update', (patch) => admin.updatePolicy(patch || {}));
handle('admin:employees', (period) => admin.employees(period));
handle('admin:preview-roles', () => admin.previewRoles());
handle('admin:employee', (query) => typeof query === 'string' ? admin.employee(query) : admin.employee(query.id, query.month, query.known));
handle('admin:employeeDay', (query) => admin.employeeDay(query.id, query.day, query.cursor));
handle('admin:diagnostics', (id) => admin.diagnostics(id));
handle('admin:avatar', (id) => admin.avatar(id));
handle('admin:screenshots', (query) => admin.screenshots(query || {}));
handle('admin:recordings', (query) => admin.recordings(query || {}));
handle('admin:image', (id) => admin.image(id));
handle('admin:clip', (id) => admin.clip(id));

handle('sync:now', () => sync.run());
handle('sync:status', () => sync.status());

handle('window:minimize', () => windows.getMainWindow()?.minimize());
handle('window:close', () => windows.getMainWindow()?.close());
handle('window:close-idle-warning', () => windows.closeIdleWindow());
handle('app:version', () => app.getVersion());
handle('app:update-check', async () => (await updatePolicy.refresh()).manifest);
handle('app:release-policy', () => updatePolicy.snapshot());
handle('app:storage-status', () => ({ available: !localStorageFailed }));
handle('app:quit', () => quitApp());
handle('app:update-status', () => updater.status());
handle('app:install-update', () => updater.install({ beforeInstall: saveBeforeUpdate }));
handle('app:open-update', (url) => updater.openDownload(url));

process.on('uncaughtException', (err) => {
  log.error('uncaught', err);
  if (app.isReady()) dialog.showErrorBox('Chronexa error', String(err?.message || err));
});
