/**
 * Schedule slots in a configured IANA time zone, DST-aware. Reports cover the interval between
 * scheduled slots, never the actual (possibly delayed) execution time.
 *
 * Local times that do not exist (spring-forward gap) move forward to the first valid instant;
 * ambiguous local times (fall-back overlap) resolve to the earlier instant.
 */

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function localParts(at: Date, timeZone: string): LocalParts {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  const get = (type: string): number => Number(fmt.formatToParts(at).find((p) => p.type === type)?.value ?? NaN);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute') };
}

function offsetMinutes(at: Date, timeZone: string): number {
  const p = localParts(at, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return Math.round((asUtc - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}

/** The UTC instant of a local wall-clock time. */
export function zonedTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  // Candidate instants using the offsets around the naive time; pick the earliest that matches.
  const offsets = new Set([offsetMinutes(new Date(naive - 36 * 3_600_000), timeZone), offsetMinutes(new Date(naive), timeZone), offsetMinutes(new Date(naive + 36 * 3_600_000), timeZone)]);
  const matches = [...offsets]
    .map((o) => new Date(naive - o * 60_000))
    .filter((d) => {
      const p = localParts(d, timeZone);
      return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute;
    })
    .sort((a, b) => a.getTime() - b.getTime());
  if (matches[0] !== undefined) return matches[0];
  // Gap: the wall time does not exist. Use the instant the clocks jump to.
  for (let m = 1; m <= 180; m++) {
    const probe = new Date(naive - Math.max(...offsets) * 60_000 + m * 60_000);
    const p = localParts(probe, timeZone);
    if (p.day === day && (p.hour > hour || (p.hour === hour && p.minute >= minute))) return probe;
  }
  throw new Error(`cannot resolve local time ${String(year)}-${String(month)}-${String(day)} ${String(hour)}:${String(minute)} in ${timeZone}`);
}

export function localDate(at: Date, timeZone: string): string {
  const p = localParts(at, timeZone);
  return `${String(p.year)}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function parseHm(time: string): [number, number] {
  const m = /^(\d{2}):(\d{2})$/.exec(time);
  if (m === null) throw new Error(`invalid time ${time}`);
  return [Number(m[1]), Number(m[2])];
}

function dailySlotOn(date: string, time: string, timeZone: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (m === null) throw new Error(`invalid date ${date}`);
  const [hh, mm] = parseHm(time);
  return zonedTimeToUtc(Number(m[1]), Number(m[2]), Number(m[3]), hh, mm, timeZone);
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface Slot {
  /** Local calendar date of the slot, used in report names. */
  date: string;
  /** Slot instant (inclusive window end). */
  at: string;
  /** Previous slot instant (exclusive window start). */
  previous: string;
}

/** The daily slot on a given local date, or the latest slot at or before `now`. */
export function dailySlot(time: string, timeZone: string, ref: { date: string } | { now: Date }): Slot {
  let date: string;
  if ('date' in ref) date = ref.date;
  else {
    date = localDate(ref.now, timeZone);
    if (dailySlotOn(date, time, timeZone).getTime() > ref.now.getTime()) date = addDays(date, -1);
  }
  return { date, at: dailySlotOn(date, time, timeZone).toISOString(), previous: dailySlotOn(addDays(date, -1), time, timeZone).toISOString() };
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

function weekdayOf(date: string): Weekday {
  return WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()] ?? 'sunday';
}

/**
 * A weekly slot (e.g. Wednesday 07:30 local): the slot on a given local date (which must fall on
 * `weekday`) or the latest one at or before `now`. The window starts `windowDays` local days
 * earlier at the same local time, so DST changes never shift the boundaries.
 */
export function weeklySlot(time: string, weekday: Weekday, timeZone: string, ref: { date: string } | { now: Date }, windowDays = 7): Slot {
  let date: string;
  if ('date' in ref) {
    if (weekdayOf(ref.date) !== weekday) throw new Error(`${ref.date} is a ${weekdayOf(ref.date)}, not a ${weekday}`);
    date = ref.date;
  } else {
    date = localDate(ref.now, timeZone);
    while (weekdayOf(date) !== weekday || dailySlotOn(date, time, timeZone).getTime() > ref.now.getTime()) date = addDays(date, -1);
  }
  return { date, at: dailySlotOn(date, time, timeZone).toISOString(), previous: dailySlotOn(addDays(date, -windowDays), time, timeZone).toISOString() };
}
