const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dhaka', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' });

function dhakaDay(value) {
  const parts = Object.fromEntries(day.formatToParts(new Date(value)).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function dhakaClock(value) { return clock.format(new Date(value)); }
function minuteOf(value) { const [hour, minute] = String(value || '00:00').split(':').map(Number); return hour * 60 + minute; }
function localMinute(value) { return minuteOf(dhakaClock(value)); }

function dutySegments(work) {
  const rows = Array.isArray(work?.segments) && work.segments.length ? work.segments : [{ start: work?.officeStart || '09:00', end: work?.officeEnd || '17:00' }];
  return rows.filter(row => /^\d\d:\d\d$/.test(row.start) && /^\d\d:\d\d$/.test(row.end)).sort((a, b) => minuteOf(a.start) - minuteOf(b.start));
}

function scheduledPeriod(value, segments, forAttendance = false) {
  if (!segments.length) return null;
  const now = new Date(value).getTime();
  const dayStart = Date.parse(`${dhakaDay(value)}T00:00:00+06:00`);
  const periods = [];
  for (let day = -1; day <= 1; day++) for (let index = 0; index < segments.length; index++) {
    const row = segments[index];
    const start = dayStart + day * 86400000 + minuteOf(row.start) * 60000;
    const end = dayStart + day * 86400000 + (minuteOf(row.end) <= minuteOf(row.start) ? minuteOf(row.end) + 1440 : minuteOf(row.end)) * 60000;
    periods.push({ index, start, end, expected: row.start });
  }
  const inside = periods.find(row => now >= row.start && (forAttendance ? now < row.end : now <= row.end));
  if (inside) return inside;
  const lateOvernight = periods.filter(row => minuteOf(segments[row.index].end) <= minuteOf(segments[row.index].start) && row.end < now && now - row.end <= 2 * 3600000).sort((a, b) => b.end - a.end)[0];
  if (lateOvernight && !forAttendance) return lateOvernight;
  return periods.filter(row => row.start > now).sort((a, b) => a.start - b.start)[0] || periods.at(-1);
}

function dutyDayFor(value, work) {
  const calendarDay = dhakaDay(value);
  const segments = dutySegments(work);
  const selected = scheduledPeriod(value, segments);
  if (!selected) return calendarDay;
  const segment = segments[selected.index];
  if (minuteOf(segment.end) >= minuteOf(segment.start)) return calendarDay;
  const selectedDay = dhakaDay(selected.start);
  return selectedDay < calendarDay ? selectedDay : calendarDay;
}

function checkInState(punches = [], work, now = new Date()) {
  const segments = dutySegments(work);
  let selected = scheduledPeriod(now, segments, true);
  const rows = punches.filter(punch => dhakaDay(punch.checkedInAt) === dhakaDay(now));
  const hasPunch = period => Boolean(period && punches.some(punch => scheduledPeriod(punch.checkedInAt, segments, true)?.start === period.start));
  // Once checked in, keep today's completed shift covered through a break or
  // overtime. The next actual shift start (or day) requires its own check-in.
  // An early punch for the upcoming shift still takes priority.
  if (selected?.start > new Date(now).getTime() && !hasPunch(selected)) {
    const dayStart = Date.parse(`${dhakaDay(now)}T00:00:00+06:00`);
    const previous = segments.flatMap((segment, index) => {
      const today = { index, expected: segment.start, start: dayStart + minuteOf(segment.start) * 60000 };
      return minuteOf(segment.end) < minuteOf(segment.start) ? [today, { ...today, start: today.start - 86400000 }] : [today];
    })
      .filter(period => period.start <= new Date(now).getTime()).sort((a, b) => b.start - a.start)[0];
    if (hasPunch(previous)) selected = previous;
  }
  const covered = hasPunch(selected);
  const delta = selected ? Math.round((new Date(now).getTime() - selected.start) / 60000) : null;
  return { segments, period: selected?.index ?? -1, periodStart: selected?.start ?? null, expected: selected?.expected ?? null, delta, covered, rows };
}

function punctuality(punch, work) {
  const segments = dutySegments(work);
  const selected = scheduledPeriod(punch.checkedInAt, segments, true);
  const delta = selected ? Math.round((new Date(punch.checkedInAt).getTime() - selected.start) / 60000) : null;
  return { expected: selected?.expected ?? null, delta, label: delta === null ? 'Unscheduled' : delta < 0 ? `${duration(-delta)} early` : delta > 0 ? `${duration(delta)} late` : 'On time' };
}

function duration(minutes) { const hours = Math.floor(minutes / 60); const rest = minutes % 60; return [hours ? `${hours}h` : '', rest ? `${rest}m` : ''].filter(Boolean).join(' ') || '0m'; }

module.exports = { dhakaDay, dhakaClock, minuteOf, localMinute, dutySegments, scheduledPeriod, dutyDayFor, checkInState, punctuality };
