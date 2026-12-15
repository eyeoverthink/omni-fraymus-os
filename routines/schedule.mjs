// Schedules as data, and when they next fall due.
//
//   { type: "once",     at: ISO time }
//   { type: "interval", minutes: 5..10080 }
//   { type: "daily",    time: "HH:MM", timeZone }
//   { type: "weekly",   days: [0..6] (0 = Sunday), time: "HH:MM", timeZone }
//   { type: "cron",     expr: "m h dom mon dow", timeZone }   (five fields; at least 5 minutes apart)
//
// Times of day are wall-clock times in the schedule's IANA time zone. A wall
// time that does not exist on a day (a spring-forward gap) runs at the first
// minute after the gap; one that happens twice (an autumn overlap) runs once,
// at the first.

const MIN_INTERVAL = 5;
const MAX_INTERVAL = 7 * 24 * 60;

function parts(date, timeZone) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute), dow };
}

/** Is this an IANA time zone this runtime knows? */
export function validTimeZone(tz) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

function parseTime(s) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(s ?? ""));
  if (!m) throw new Error(`a time of day must be HH:MM, not ${s}`);
  return { h: Number(m[1]), mi: Number(m[2]) };
}

function field(text, min, max) {
  const values = new Set();
  for (const part of String(text).split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad step in ${part}`);
    let lo, hi;
    if (range === "*") { lo = min; hi = max; }
    else if (/^\d+-\d+$/.test(range)) [lo, hi] = range.split("-").map(Number);
    else if (/^\d+$/.test(range)) { lo = Number(range); hi = stepText === undefined ? lo : max; }
    else throw new Error(`bad cron field ${part}`);
    if (lo < min || hi > max || lo > hi) throw new Error(`cron value out of range in ${part}`);
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
}

/** Parse a five-field cron expression into sets. */
export function parseCron(expr) {
  const f = String(expr ?? "").trim().split(/\s+/);
  if (f.length !== 5) throw new Error("a cron expression has five fields: minute hour day month weekday");
  const dow = field(f[4], 0, 7);
  if (dow.has(7)) { dow.delete(7); dow.add(0); }
  return { minute: field(f[0], 0, 59), hour: field(f[1], 0, 23), dom: field(f[2], 1, 31), month: field(f[3], 1, 12), dow, domAny: f[2] === "*", dowAny: f[4] === "*" };
}

function matchesCron(c, p) {
  if (!c.minute.has(p.mi) || !c.hour.has(p.h) || !c.month.has(p.mo)) return false;
  // standard cron: when both day fields are restricted, either may match
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return c.dow.has(p.dow);
  if (c.dowAny) return c.dom.has(p.d);
  return c.dom.has(p.d) || c.dow.has(p.dow);
}

/** Check a schedule; returns it normalised or throws with a reason a person can read. */
export function validateSchedule(s) {
  if (!s || typeof s !== "object") throw new Error("a schedule is an object");
  const tz = s.timeZone ?? "UTC";
  if (["daily", "weekly", "cron"].includes(s.type) && !validTimeZone(tz)) throw new Error(`unknown time zone ${tz}`);
  switch (s.type) {
    case "once": {
      const at = new Date(s.at);
      if (Number.isNaN(at.getTime())) throw new Error("a one-time schedule needs `at`, an ISO time");
      return { type: "once", at: at.toISOString() };
    }
    case "interval": {
      const m = Number(s.minutes);
      if (!Number.isInteger(m) || m < MIN_INTERVAL || m > MAX_INTERVAL) throw new Error(`an interval is ${MIN_INTERVAL} to ${MAX_INTERVAL} minutes`);
      return { type: "interval", minutes: m };
    }
    case "daily": parseTime(s.time); return { type: "daily", time: s.time, timeZone: tz };
    case "weekly": {
      parseTime(s.time);
      const days = [...new Set(s.days ?? [])];
      if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new Error("weekly days are 0 (Sunday) to 6");
      return { type: "weekly", days: days.sort(), time: s.time, timeZone: tz };
    }
    case "cron": {
      const c = parseCron(s.expr);
      // at least 5 minutes apart: check the gaps over two days of minutes
      let last = null;
      const start = Date.UTC(2026, 0, 5);
      for (let t = start; t < start + 2 * 86400000; t += 60000) {
        if (matchesCron(c, parts(new Date(t), tz))) {
          if (last !== null && t - last < MIN_INTERVAL * 60000) throw new Error("cron runs must be at least 5 minutes apart");
          last = t;
        }
      }
      return { type: "cron", expr: s.expr.trim(), timeZone: tz };
    }
    default: throw new Error(`unknown schedule type ${s.type}`);
  }
}

/**
 * The next time a schedule falls due strictly after `after` (a Date), or null
 * for a one-time schedule that has passed. `lastRun` is used by intervals.
 */
export function nextRun(schedule, after, lastRun = null) {
  const s = validateSchedule(schedule);
  const from = after.getTime();
  if (s.type === "once") { const t = new Date(s.at).getTime(); return t > from ? new Date(t) : null; }
  if (s.type === "interval") {
    const base = lastRun ? lastRun.getTime() : from;
    let t = base + s.minutes * 60000;
    if (t <= from) t = from + s.minutes * 60000 - ((from - base) % (s.minutes * 60000));
    return new Date(t);
  }
  // walk forward minute by minute in wall-clock terms (at most 8 days, or a year for cron)
  const { h, mi } = s.type === "cron" ? { h: null, mi: null } : parseTime(s.time);
  const cron = s.type === "cron" ? parseCron(s.expr) : null;
  const limit = s.type === "cron" ? 366 * 1440 : 8 * 1440;
  let t = Math.floor(from / 60000) * 60000 + 60000;
  let seenDay = null; // daily/weekly: the wall-clock day already scheduled (for gaps and overlaps)
  for (let i = 0; i < limit; i++, t += 60000) {
    const p = parts(new Date(t), s.timeZone);
    if (cron) { if (matchesCron(cron, p)) return new Date(t); continue; }
    const dayKey = `${p.y}-${p.mo}-${p.d}`;
    const dayOk = s.type === "daily" || s.days.includes(p.dow);
    if (!dayOk || seenDay === dayKey) continue;
    // at or past the wall time on this day: the first such minute is the run (a gap pushes it later)
    if (p.h > h || (p.h === h && p.mi >= mi)) {
      seenDay = dayKey;
      // only if the wall time was not already passed before `after` on this same day
      const prev = parts(new Date(t - 60000), s.timeZone);
      const prevKey = `${prev.y}-${prev.mo}-${prev.d}`;
      if (prevKey === dayKey && (prev.h > h || (prev.h === h && prev.mi >= mi))) continue;
      return new Date(t);
    }
  }
  return null;
}
