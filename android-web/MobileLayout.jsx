import CheckInGate from '../desktop/src/components/CheckInGate.jsx';
import React, { lazy, Suspense, useEffect, useState } from 'react';
const Employees = lazy(() => import('../desktop/src/pages/admin/Employees.jsx'));
const Policy = lazy(() => import('../desktop/src/pages/admin/Policy.jsx'));
import ActivityHistory from '../desktop/src/pages/admin/ActivityHistory.jsx';
import { humanDuration } from '../desktop/src/lib/format.js';
import { native, request } from './bridge.js';
import { BrandMark, NavIcon } from './icons.jsx';
import MobileCheckIns from './MobileCheckIns.jsx';
import { checkInState } from '../desktop/src/lib/check-ins.js';

const dhakaDay = value => new Date(new Date(value).getTime() + 21600000).toISOString().slice(0, 10);
// Selected-day sessions load on demand (paged); older servers send the month inline.
function ActivityDay({ activity, selectedDay }) {
  const [state, setState] = useState({ rows: [], next: null, loading: false, error: '' });
  const paged = Boolean(activity?.sessionsPaged);
  const hasDay = (activity?.daily || []).some(row => row.date === selectedDay && row.sessionCount);
  const fetchDay = (cursor, append) => {
    setState(current => ({ ...current, loading: true, error: '' }));
    return request(`/api/agent/activity?lean=1&day=${selectedDay}${cursor ? `&cursor=${cursor}` : ''}`)
      .then(page => setState(current => ({ rows: append ? [...current.rows, ...(page.sessions || [])] : page.sessions || [], next: page.nextCursor ?? null, loading: false, error: '' })))
      .catch(e => setState(current => ({ ...current, loading: false, error: e.message })));
  };
  useEffect(() => {
    if (!paged || !hasDay) { setState({ rows: [], next: null, loading: false, error: '' }); return undefined; }
    let live = true;
    setState({ rows: [], next: null, loading: true, error: '' });
    request(`/api/agent/activity?lean=1&day=${selectedDay}`)
      .then(page => { if (live) setState({ rows: page.sessions || [], next: page.nextCursor ?? null, loading: false, error: '' }); })
      .catch(e => { if (live) setState({ rows: [], next: null, loading: false, error: e.message }); });
    return () => { live = false; };
  }, [paged, hasDay, selectedDay, activity?.revision]);
  const rows = paged ? state.rows : (activity?.sessions || []).filter(row => (row.dutyDate || dhakaDay(row.startedAt)) === selectedDay);
  return <>{state.loading && !rows.length && <p>Loading sessions…</p>}{state.error && <p className="form-error">{state.error} <button type="button" className="btn" onClick={() => fetchDay(null, false)}>Retry</button></p>}{rows.map(row => <article className="mobile-task" key={row.id}><strong>{row.taskTitle || row.note || 'General work'}</strong><p>{dhakaTime(row.startedAt)} · {humanDuration(row.activeSeconds)}</p></article>)}{paged && state.next && <button type="button" className="btn" disabled={state.loading} onClick={() => fetchDay(state.next, true)}>Load more</button>}</>;
}
const dhakaTime = value => new Intl.DateTimeFormat('en-BD', { timeZone: 'Asia/Dhaka', hour: 'numeric', minute: '2-digit' }).format(new Date(value));

function Avatar({ user, large = false }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [user?.id, user?.avatarVersion]);
  const url = user?.hasAvatar && !failed ? `https://appassets.androidplatform.net/media/api/agent/me/avatar?v=${encodeURIComponent(user.avatarVersion || '1')}` : null;
  return <span className={`mobile-avatar ${large ? 'large' : ''}`}>{url ? <img src={url} alt="" onError={() => setFailed(true)} /> : <svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="15" r="6" /><path d="M8 34a12 12 0 0 1 24 0" /></svg>}</span>;
}

function TaskScreen({ tasks, taskId, setTaskId, timer, busy, act, load, setTab, checkedIn, loadHistory, historyMore }) {
  const [filter, setFilter] = useState('open');
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState('');
  const [comments, setComments] = useState({});
  const [details,setDetails]=useState({});
  useEffect(()=>{if(!expanded)return;let live=true;request(`/api/agent/tasks?taskId=${encodeURIComponent(expanded)}`).then(data=>{if(live&&data.tasks?.[0])setDetails(old=>({...old,[expanded]:data.tasks[0]}));}).catch(()=>{});return()=>{live=false;};},[expanded,tasks]);

  const [notes, setNotes] = useState({});
  const [reasons, setReasons] = useState({});
  const rows = tasks.filter(task => filter === 'all' || task.status === filter);
  const pages = Math.max(1, Math.ceil(rows.length / 8));
  const current = Math.min(page, pages);
  return <section className="mobile-page mobile-tasks-page">
    <div className="mobile-page-intro"><h1>My tasks</h1></div>
    <div className="mobile-filter-row" role="group" aria-label="Task status">{[['open', 'To do'], ['pending_approval', 'Pending'], ['done', 'Completed'], ['all', 'All']].map(([id, label]) => <button key={id} type="button" aria-pressed={filter === id} onClick={() => { setFilter(id); setPage(1); }}>{label}</button>)}</div>
    <div className="mobile-task-list">{rows.slice((current - 1) * 8, current * 8).map(task => <article key={task.id} className={`mobile-task ${taskId === task.id ? 'selected' : ''}`}>
      <button className="mobile-task-summary" type="button" aria-expanded={expanded === task.id} onClick={() => setExpanded(value => value === task.id ? '' : task.id)}><span><strong>{task.title}</strong><small>{task.context || task.priority || 'Assigned task'}</small></span><span className={`mobile-status ${task.status}`}>{task.status === 'pending_approval' ? 'Pending' : task.status === 'done' ? 'Done' : 'To do'}</span></button>
      {expanded === task.id && <div className="mobile-task-detail"><p className="mobile-description">{details[task.id]?.description || task.description || (task.summary?'Loading details�':'No description.')}</p>{(details[task.id]?.resources || task.resources)?.map(resource => <button key={resource.id} className="btn" type="button" onClick={() => act(() => native('open', { url: resource.url }))}>{resource.name || resource.url}</button>)}{(details[task.id]?.comments || task.comments)?.map((comment, index) => <p className="mobile-comment" key={comment.id || index}>{comment.body || comment.content || comment.text}</p>)}<label>Comment<textarea value={comments[task.id] || ''} onChange={event => setComments(value => ({ ...value, [task.id]: event.target.value }))} maxLength={5000} /></label><button className="btn" disabled={busy || !comments[task.id]?.trim()} onClick={() => act(async () => { await request(`/api/agent/tasks/${encodeURIComponent(task.id)}/comments`, 'POST', { body: comments[task.id].trim() }); setComments(value => ({ ...value, [task.id]: '' })); await load(); })}>Post comment</button>
      {task.status === 'open' && <div className="mobile-task-actions"><button className="btn" disabled={timer.running || busy || !checkedIn} onClick={() => { setTaskId(task.id); setTab('track'); }}>Track this task</button><label>Completion note<textarea value={notes[task.id] || ''} onChange={event => setNotes(value => ({ ...value, [task.id]: event.target.value }))} maxLength={5000} /></label><label>Delay reason (if needed)<input value={reasons[task.id] || ''} onChange={event => setReasons(value => ({ ...value, [task.id]: event.target.value }))} /></label><button className="btn primary" disabled={busy || timer.running} onClick={() => act(async () => { await request(`/api/agent/tasks/${encodeURIComponent(task.id)}`, 'PATCH', { status: 'done', completionNote: notes[task.id] || '', delayReason: reasons[task.id] || '' }); await load(); })}>Submit for approval</button></div>}</div>}
    </article>)}{!rows.length && <p className="mobile-empty">No tasks here.</p>}</div>
    {historyMore && (filter === 'done' || filter === 'all') && <div className="mobile-task-older"><button className="btn" type="button" disabled={busy} onClick={() => act(loadHistory)}>Load older completed tasks</button></div>}
    {rows.length > 8 && <footer className="mobile-task-pager"><span>{(current - 1) * 8 + 1}–{Math.min(current * 8, rows.length)} of {rows.length}</span><div><button disabled={current <= 1} onClick={() => setPage(value => value - 1)} aria-label="Previous page">‹</button><span>{current} / {pages}</span><button disabled={current >= pages} onClick={() => setPage(value => value + 1)} aria-label="Next page">›</button></div></footer>}
  </section>;
}

export default function MobileLayout(props) {
  const { account, setAccount, tab, setTab, error, setError, busy, timer, setTimer, tasks, setTasks, taskId, setTaskId, note, setNote, policy, activity, setActivity, selectedDay, setSelectedDay, attendance, setAttendance, refreshAttendance, submitAttendance, update, auto, setAuto, floating, setFloating, act, refresh, load, loadHistory, historyMore, checkUpdate, outdated, todaySeconds, current, captureRequired } = props;
  const admin = account.user?.canManageTrackingPolicy;
  const canViewEmployees = admin || account.user?.canViewEmployeeTracking;
  const openTasks = tasks.filter(task => task.status === 'open');
  const checkin = checkInState(attendance?.recentPunches || attendance?.punches || [], policy?.work);
  if (!policy?.work) checkin.covered = false;
  const [checkInNotice, setCheckInNotice] = useState('');
  const recordCheckIn = async () => {
    const early = checkin.delta !== null && checkin.delta < 0;
    const result = await submitAttendance();
    const refreshed = checkInState(result.recentPunches || result.punches || [], policy?.work);
    setCheckInNotice(!refreshed.covered ? 'A recent check-in exists. Try again when this duty period begins.' : early ? `Early check-in recorded. Duty starts at ${checkin.expected}.` : 'Check-in recorded.');
  };
  const performCheckIn = () => act(recordCheckIn);
  const startTracking = async () => {
    const result = await native('start', { taskId: taskId ? 'bmos:' + taskId : note ? '' : current?.taskId || '', taskNote: tasks.find(task => task.id === taskId)?.title || note || current?.taskNote || 'General work' });
    if (result.attendance) setAttendance(result.attendance);
    await refresh();
  };
  const targetHours = Number(policy?.work?.dailyTargetHours ?? 0);
  const progress = targetHours > 0 ? Math.min(100, Math.round(todaySeconds / (targetHours * 3600) * 100)) : 0;
  return <div className="mobile-app">
    <header className="mobile-head"><strong><span className="mobile-logo"><BrandMark /></span><span className="mobile-wordmark"><small>WORKSPACE</small>Chronexa</span></strong><button className="mobile-avatar-button" type="button" aria-label="Open profile" onClick={() => setTab('profile')}><Avatar user={account.user} /></button></header>
    {outdated && <aside className="mobile-notice"><strong>Chronexa {update.latestVersion} is available</strong><p>{update.required ? 'Update to continue tracking.' : 'A new Android version is ready.'}</p><button className="btn primary" onClick={() => act(() => native('installUpdate'))} disabled={busy}>Download update</button></aside>}
    {error && <aside className="mobile-error" role="alert">{error}<button aria-label="Dismiss error" onClick={() => setError('')}>×</button></aside>}
    {attendance?.unavailable && <aside className="mobile-error" role="status">Could not verify attendance. <button className="btn" onClick={() => act(refreshAttendance)}>Retry attendance</button></aside>}
    <main className="mobile-main">
      {tab === 'track' && <section className="mobile-page mobile-home"><div className="mobile-page-intro"><span className="mobile-eyebrow">{new Intl.DateTimeFormat('en-BD', { timeZone: 'Asia/Dhaka', weekday: 'long', day: 'numeric', month: 'long' }).format(new Date())}</span><h1>Good {new Date().getHours() < 12 ? 'morning' : new Date().getHours() < 17 ? 'afternoon' : 'evening'}, {account.user?.name?.split(' ')[0] || 'there'}.</h1></div>
        <CheckInGate locked={!checkin.covered && !timer.running} attendance={attendance} scheduleReady={Boolean(policy?.work)} onCheckIn={recordCheckIn}><article className={`mobile-timer ${timer.running ? 'running' : ''}`}><div className="mobile-timer-top"><span>{timer.running ? 'TRACKING NOW' : current && timer.reason !== 'manual-stop' ? 'PAUSED' : 'READY TO START'}</span><small>{timer.syncing ? 'Syncing…' : timer.pending ? 'Waiting to sync' : 'Synced'}</small></div><div className="mobile-time-ring" style={{ '--progress': `${progress}%` }}><div><strong>{humanDuration(todaySeconds)}</strong><span>tracked today</span></div></div><p>{timer.running ? current?.taskNote || 'General work' : taskId ? tasks.find(task => task.id === taskId)?.title : current?.taskNote || 'General work'}</p><button className="btn primary" disabled={busy || (!timer.running && (!checkin.covered || (outdated && update.required)))} onClick={() => act(async () => { if (timer.running) await native('pause'); else return startTracking(); await refresh(); })}>{busy ? 'Please wait…' : timer.running ? 'Pause tracking' : current && timer.reason !== 'manual-stop' ? 'Resume tracking' : 'Start tracking'}</button>{(timer.error || timer.syncError) && <p className="form-error">{timer.error || timer.syncError}</p>}</article></CheckInGate>
        <div className="mobile-day-grid"><article><span>Today</span><strong>{humanDuration(todaySeconds)}</strong><small>Work time</small></article><article><span>Tasks</span><strong>{openTasks.length}</strong><small>To do</small></article><article><span>Progress</span><strong>{targetHours > 0 ? `${progress}%` : '—'}</strong><small>{targetHours > 0 ? 'Daily target' : 'No target set'}</small></article></div>
        {!timer.running && <label className="mobile-note">Work note<input value={note} onChange={event => { setNote(event.target.value); if (event.target.value) setTaskId(''); }} placeholder="What are you working on?" maxLength={300} /></label>}
        <CheckInGate locked={!checkin.covered} attendance={attendance} scheduleReady={Boolean(policy?.work)} onCheckIn={recordCheckIn}><div><div className="mobile-section-title"><div><span className="mobile-eyebrow">UP NEXT</span><h2>Assigned tasks</h2></div><button onClick={() => setTab('tasks')}>View all</button></div><div className="mobile-home-tasks">{openTasks.slice(0, 3).map(task => <button key={task.id} onClick={() => { setTab('tasks'); }}><span><strong>{task.title}</strong><small>{task.context || task.priority || 'Assigned task'}</small></span><span aria-hidden="true">›</span></button>)}{!openTasks.length && <p>No tasks waiting. You can track general work.</p>}</div></div></CheckInGate>
      </section>}
      {tab === 'tasks' && <CheckInGate className="page-gate" locked={!checkin.covered} attendance={attendance} scheduleReady={Boolean(policy?.work)} onCheckIn={recordCheckIn}><TaskScreen tasks={tasks} taskId={taskId} setTaskId={setTaskId} timer={timer} busy={busy} act={act} load={load} setTab={setTab} checkedIn={checkin.covered} loadHistory={loadHistory} historyMore={historyMore} /></CheckInGate>}
      {tab === 'checkins' && <MobileCheckIns attendance={attendance} work={policy?.work} onCheckIn={performCheckIn} onRefresh={refreshAttendance} busy={busy} notice={checkInNotice} />}
      {tab === 'activity' && <section className="mobile-page"><div className="mobile-page-intro"><span className="mobile-eyebrow">YOUR RECORD</span><h1>My activity</h1></div><ActivityHistory daily={activity?.daily || []} targetHours={activity?.dailyTargetHours ?? 0} selectedDay={selectedDay} onSelect={setSelectedDay} /><h2>{selectedDay}</h2><ActivityDay activity={activity} selectedDay={selectedDay} /></section>}
      {tab === 'team' && canViewEmployees && <div className="mobile-admin-screen"><Suspense fallback={<p>Loading�</p>}><Employees /></Suspense></div>}
      {tab === 'config' && admin && <div className="mobile-admin-screen"><Suspense fallback={<p>Loading�</p>}><Policy /></Suspense></div>}
      {tab === 'profile' && <section className="mobile-page mobile-profile"><div className="mobile-profile-card"><Avatar user={account.user} large /><h1>{account.user?.name || 'Your profile'}</h1><p>{account.user?.email}</p><span>{account.user?.role || 'Team member'}</span></div><h2>Settings</h2><label className="mobile-toggle">Floating timer<input type="checkbox" checked={floating} onChange={event => act(async () => { const result = await native('floating', { enabled: event.target.checked }); setFloating(result.floating !== false); await refresh(); })} /></label>{floating && timer.floatingPermissionGranted === false && <button className="mobile-menu-row" onClick={() => act(async () => { await native('floating', { enabled: true }); await refresh(); })}><span>Allow display over other apps</span><span aria-hidden="true">›</span></button>}<label className="mobile-toggle">Auto update<input type="checkbox" checked={auto} onChange={event => { setAuto(event.target.checked); localStorage.setItem('autoUpdate', event.target.checked); }} /></label><button className="mobile-menu-row" onClick={checkUpdate}><span>Check for updates</span><span aria-hidden="true">›</span></button><p className="mobile-version">Chronexa {account.version} · Android</p><button className="btn" disabled={busy || timer.running} onClick={() => act(async () => { await native('sync'); await native('logout'); setAccount({ ...account, signedIn: false, user: null }); setTasks([]); setActivity(null); setTimer({}); })}>Sign out</button></section>}
    </main>
    <nav className="mobile-nav" aria-label="Main navigation">{[['track', 'Home'], ['tasks', 'Tasks'], ['checkins', 'Check-ins'], ['activity', 'Activity'], ...(canViewEmployees ? [['team', 'Team']] : []), ...(admin ? [['config', 'Admin']] : [])].map(([id, label]) => <button key={id} type="button" aria-label={label} aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}><span className="mobile-nav-icon"><NavIcon name={id} /></span><span className="mobile-nav-label">{label}</span></button>)}</nav>
  </div>;
}
