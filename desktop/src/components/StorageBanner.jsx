// Deliberately has no close button: while local storage is down no time is recorded,
// so the warning must stay visible until the app is restarted.
export default function StorageBanner({ status }) {
  if (!status || status.available !== false) return null;
  return (
    <aside className="session-banner" role="alert">
      <div className="session-text">
        <strong>Chronexa could not open its local data, so time is not being tracked.</strong>
        <small>Restart the app; if this continues, contact your admin.</small>
      </div>
    </aside>
  );
}
