import { lazy, Suspense, useCallback, useEffect, useState } from 'react';

import Home from './pages/Home.jsx';
import Tasks from './pages/Tasks.jsx';
import CheckIns from './pages/CheckIns.jsx';
import Activity from './pages/Activity.jsx';
import Profile from './pages/Profile.jsx';
import SignIn from './pages/SignIn.jsx';
const Policy = lazy(() => import('./pages/admin/Policy.jsx'));
const Employees = lazy(() => import('./pages/admin/Employees.jsx'));
import { refreshView, useViewRefresh } from './lib/view-refresh.js';
import { useTrackerState, useTasks, useTheme, useAccount, useProfile, useReleasePolicy, useStorageStatus } from './lib/hooks.js';
import RequiredUpdate from './components/RequiredUpdate.jsx';
import SessionBanner from './components/SessionBanner.jsx';
import UpdateBanner from './components/UpdateBanner.jsx';
import StorageBanner from './components/StorageBanner.jsx';
import { readViewState, saveViewState, restoreTab } from './lib/view-state.js';
import { IconSun, IconMoon } from './components/Icons.jsx';
import { useAttendance } from './lib/use-attendance.js';

const readAttendance = options => window.api.attendance.today(options);
const writeAttendance = () => window.api.attendance.checkIn();
const subscribeAttendance = listener => {
  const change = window.api.attendance.onChange(listener);
  const invalidate = window.api.attendance.onInvalidated(() => listener({ unavailable: true, invalidated: true }));
  return () => { change(); invalidate(); };
};

const TABS = [
  { id: 'tracker', label: 'Tracker' },
  { id: 'tasks', label: 'My Tasks' },
  { id: 'activity', label: 'My Activity' },
  { id: 'checkins', label: 'Check-ins' },
];

export default function App() {
  const policy = useReleasePolicy();
  const storage = useStorageStatus();
  const [account, refreshAccount] = useAccount();
  if (!account) return <div className="fallback"><div className="fallback-card"><p>Starting…</p></div></div>;
  if (!account.signedIn) return <SignIn onSignedIn={refreshAccount} />;
  if (policy.blocked) return <RequiredUpdate policy={policy} />;
  return <Application storage={storage} update={policy.manifest} account={account} refreshAccount={refreshAccount} />;
}

function Application({ storage, update, account, refreshAccount }) {
  const accountKey = account?.user?.id;
  const [tab, setTab] = useState(() => restoreTab(account));
  const [previewRoles, setPreviewRoles] = useState([]);
  const [previewId, setPreviewId] = useState('');
  const [previewMemberId, setPreviewMemberId] = useState('');
  const [previewError, setPreviewError] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [draftRoleId, setDraftRoleId] = useState('');
  const [draftMemberId, setDraftMemberId] = useState('');
  const { snapshot, error } = useTrackerState(tab === 'tracker' || tab === 'tasks');
  const tasks = useTasks();
  const [theme, toggleTheme] = useTheme();
  const { attendance, refreshAttendance, checkIn } = useAttendance({
    accountKey: account?.user?.id, read: readAttendance, write: writeAttendance,
    subscribe: subscribeAttendance, view: tab,
  });
  const { profile } = useProfile();
  // Persist the tab and the main view's scroll so a real document reload lands where the user was.
  const [restoredScroll] = useState(() => { const app = readViewState(accountKey).app; return { value: app?.tab === tab ? app.scroll : 0 }; });
  useEffect(() => { saveViewState(accountKey, 'app', { tab, scroll: restoredScroll.value }); }, [accountKey, tab]);
  useEffect(() => {
    if (!snapshot) return;
    const view = document.querySelector('.content > div');
    if (!view) return;
    if (restoredScroll.value) { view.scrollTop = restoredScroll.value; restoredScroll.value = 0; }
    let timer;
    const onScroll = () => { clearTimeout(timer); timer = setTimeout(() => saveViewState(accountKey, 'app', { scroll: view.scrollTop }), 250); };
    view.addEventListener('scroll', onScroll);
    return () => { clearTimeout(timer); view.removeEventListener('scroll', onScroll); };
  }, [accountKey, tab, Boolean(snapshot)]);
  const refreshTab = useCallback(() => {
    if (tab === 'tracker' || tab === 'tasks') return tasks.refresh();
    if (tab === 'checkins') return refreshAttendance();
    if (tab === 'profile') return window.api.profile.refresh();
  }, [tab, tasks.refresh, refreshAttendance]);
  useViewRefresh(refreshTab);
  useEffect(() => {
    const off = window.api.window.onRefresh?.(refreshView);
    const key = event => {
      if (event.key === 'F5' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r')) { event.preventDefault(); refreshView(); }
    };
    window.addEventListener('keydown', key);
    return () => { off?.(); window.removeEventListener('keydown', key); };
  }, []);
  const isRealSuperAdmin = Boolean(account?.user?.isSuperAdmin || account?.user?.roleKeys?.includes('SUPER_ADMIN'));
  const preview = previewRoles.find(role => role.id === previewId) || null;
  const draftRole = previewRoles.find(role => role.id === draftRoleId) || null;
  const previewKeys = preview ? [String(preview.key).toUpperCase()] : [];
  const previewPerms = preview?.permissions || [];
  const previewPm = previewKeys.some(key => /^(CUSTOM_)?(ASSIGNED_)?PROJECT_MANAGER(?:_|$)/.test(key));
  const previewAdmin = preview && !previewPm && (previewKeys.some(key => ['ADMIN','ADMINISTRATOR'].includes(key)) || previewPerms.some(key => ['settings.manage','attendance.manage'].includes(key)));
  const canViewEmployees = preview ? Boolean(previewPm || previewAdmin) : Boolean(account?.user?.canViewEmployeeTracking || account?.user?.canManageTrackingPolicy);
  const canConfigure = preview ? Boolean(previewAdmin) : Boolean(account?.user?.canManageTrackingPolicy);

  useEffect(() => {
    if (!isRealSuperAdmin) return;
    let live = true;
    window.api.admin.previewRoles().then(data => { if (live) setPreviewRoles(data.roles || []); }).catch(error => { if (live) setPreviewError(error.message || 'Roles unavailable'); });
    return () => { live = false; };
  }, [isRealSuperAdmin]);

  useEffect(() => {
    if (canConfigure) window.api.configuration.get().catch(() => {});
  }, [canConfigure]);

  useEffect(() => {
    if (!previewOpen) return;
    const onKeyDown = event => { if (event.key === 'Escape') setPreviewOpen(false); };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [previewOpen]);

  function openPreview() {
    if (!isRealSuperAdmin) return;
    setDraftRoleId(previewId);
    setDraftMemberId(previewMemberId);
    setPreviewError('');
    setPreviewOpen(true);
    window.api.admin.previewRoles().then(data => setPreviewRoles(data.roles || [])).catch(error => setPreviewError(error.message || 'Roles unavailable'));
  }

  function enterPreview() {
    if (!isRealSuperAdmin || !draftRole?.members?.some(member => member.id === draftMemberId)) return;
    setPreviewId(draftRoleId);
    setPreviewMemberId(draftMemberId);
    setPreviewOpen(false);
    setTab('tracker');
  }

  function exitPreview() {
    setPreviewId('');
    setPreviewMemberId('');
    setPreviewOpen(false);
    setTab('configuration');
  }

  // Say what happened rather than showing an empty window.
  if (error) {
    return (
      <div className="fallback">
        <div className="fallback-card">
          <h1>Chronexa could not start</h1>
          <p>The app could not reach its own background service. Restarting usually clears it.</p>
          <pre>{String(error.message || error)}</pre>
          <button className="btn primary" onClick={() => window.location.reload()}>
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (!snapshot || !account) {
    return (
      <div className="fallback">
        <div className="fallback-card">
          <p className="muted">Starting…</p>
        </div>
      </div>
    );
  }

  // A fresh install has no account at all. Ask who this is before showing a
  // dashboard, since the answer decides which dashboard it should be.
  if (!account.signedIn && !account.sessionExpired) return <SignIn onSignedIn={refreshAccount} />;

  const name = profile?.user?.name || account?.user?.name || account?.user?.email || 'Not signed in';
  const avatar = profile?.avatar || null;
  const tabs = [...TABS, ...(canViewEmployees ? [{ id: 'employees', label: 'Employees' }] : []), ...(canConfigure ? [{ id: 'configuration', label: 'Admin' }] : [])];

  return (
    <div className="app">
      <header className="topbar">
        <span className="brand-pill">Chronexa</span>

        <nav className="top-nav">
          {tabs.map(({ id, label }) => (
            <button key={id} className={tab === id ? 'top-tab active' : 'top-tab'} onClick={() => setTab(id)}>
              {label}
              {id === 'tasks' && tasks.open.length > 0 && <span className="nav-badge">{tasks.open.length}</span>}
            </button>
          ))}
        </nav>

        <button
          className="round-btn"
          onClick={toggleTheme}
          title={theme === 'dark' ? 'Switch to light' : 'Switch to dark'}
        >
          {theme === 'dark' ? <IconSun width={15} height={15} /> : <IconMoon width={15} height={15} />}
        </button>

        <button
          className={tab === 'profile' ? 'avatar as-button active' : 'avatar as-button'}
          onClick={() => setTab('profile')}
          title="Your profile"
        >
          {avatar ? <img src={avatar} alt="" /> : initials(name)}
        </button>
      </header>

      <StorageBanner status={storage} />
      <UpdateBanner update={update} />
      <SessionBanner account={account} onSignedIn={refreshAccount} />
      {attendance?.unavailable && <aside className="session-banner" role="status">Could not verify attendance. <button className="btn" onClick={() => refreshAttendance().catch(() => {})}>Retry attendance</button></aside>}
      <main className="content"><Suspense fallback={<p role="status">Loading…</p>}>
        {preview && tab !== 'employees' && <p className="role-preview-note">Preview mode is read only. Your own tracking and settings are shown where a role has personal pages.</p>}
        <div style={preview && tab !== 'employees' ? { pointerEvents: 'none' } : undefined}>
          {tab === 'tracker' && <Home snapshot={snapshot} tasks={tasks} account={account} profile={profile} attendance={attendance} onCheckIn={checkIn} onOpenCheckIns={() => setTab('checkins')} onOpenTasks={() => setTab('tasks')} />}
          {tab === 'tasks' && <Tasks tasks={tasks} snapshot={snapshot} account={account} attendance={attendance} onCheckIn={checkIn} />}
          {tab === 'checkins' && <CheckIns accountKey={accountKey} attendance={attendance} onCheckIn={checkIn} onRefresh={refreshAttendance} />}
          {tab === 'activity' && <Activity snapshot={snapshot} onOpenCheckIns={() => setTab('checkins')} />}
          {tab === 'employees' && canViewEmployees && <Employees accountKey={accountKey} key={`${previewId}:${previewMemberId}`} previewUserIds={previewPm ? [...new Set([...(preview.trackingConfigured ? preview.trackingUserIds : []), previewMemberId].filter(Boolean))] : null} />}
          {tab === 'configuration' && canConfigure && <Policy onViewAs={isRealSuperAdmin && !preview ? openPreview : undefined} />}
          {tab === 'profile' && <Profile />}
        </div>
      </Suspense></main>
      {isRealSuperAdmin && preview && <aside className="role-preview-dock" aria-label="Role preview controls"><div><strong>Viewing {preview.name}</strong><span>{preview.members?.find(member => member.id === previewMemberId)?.name || 'Member'} · Read only</span></div><button className="btn" onClick={openPreview}>Change role</button><button className="btn primary" onClick={exitPreview}>Exit</button></aside>}
      {isRealSuperAdmin && previewOpen && <div className="role-preview-scrim" onMouseDown={event => { if (event.target === event.currentTarget) setPreviewOpen(false); }}><section className="role-preview-dialog" role="dialog" aria-modal="true" aria-labelledby="role-preview-title"><header><div><h2 id="role-preview-title">View as role</h2><p>See Chronexa from a member's perspective.</p></div><button className="btn" aria-label="Close" onClick={() => setPreviewOpen(false)}>×</button></header><label>Role<select autoFocus value={draftRoleId} onChange={event => { const id = event.target.value; setDraftRoleId(id); setDraftMemberId(previewRoles.find(role => role.id === id)?.members?.[0]?.id || ''); }}><option value="">Choose role</option>{previewRoles.map(role => <option key={role.id} value={role.id} disabled={!role.members?.length}>{role.name}{role.members?.length ? '' : ' (no active members)'}</option>)}</select></label><label>Member<select value={draftMemberId} disabled={!draftRole} onChange={event => setDraftMemberId(event.target.value)}><option value="">Choose member</option>{(draftRole?.members || []).map(member => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label><p className="role-preview-explainer">Read only preview. You stay signed in as Super Admin.</p>{previewError && <p className="form-error" role="alert">{previewError}</p>}<footer><button className="btn" onClick={() => setPreviewOpen(false)}>Cancel</button><button className="btn primary" disabled={!draftMemberId} onClick={enterPreview}>Start preview</button></footer></section></div>}
    </div>
  );
}

function initials(name) {
  return name
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase())
    .join('');
}
