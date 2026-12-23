// A small iCalendar (RFC 5545) reader and writer: enough to turn CalDAV answers into busy
// blocks, recurring events included, and to write the service's own events.

import type { Busy, Interval } from "../availability.ts";
import { wallInstant, wallInstantShifted } from "../availability.ts";
import { addDays, dateKey, DAY, icsStamp, isValidZone, pad, parseDate, weekday } from "../time.ts";

export interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

export interface Component {
  name: string;
  props: Prop[];
  children: Component[];
}

const MAX_TEXT = 8 * 1024 * 1024;
const MAX_COMPONENTS = 20_000;
/** Steps of a recurrence walk (days, weeks, months or years): a bound for hostile rules. */
const MAX_STEPS = 20_000;

function parseLine(line: string): Prop | null {
  let i = 0;
  let quoted = false;
  let nameEnd = -1;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === ";" || c === ":")) {
      if (nameEnd < 0) nameEnd = i;
      if (c === ":") break;
    }
  }
  if (i >= line.length || nameEnd <= 0) return null;
  const params: Record<string, string> = {};
  const rawParams = line.slice(nameEnd + 1, i);
  if (line[nameEnd] === ";") {
    for (const part of rawParams.match(/(?:[^;"]|"[^"]*")+/g) ?? []) {
      const eq = part.indexOf("=");
      if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1).replace(/^"|"$/g, "");
    }
  }
  return { name: line.slice(0, nameEnd).toUpperCase(), params, value: line.slice(i + 1) };
}

/** The top-level components of an iCalendar text (normally one VCALENDAR). */
export function parseIcs(text: string): Component[] {
  if (text.length > MAX_TEXT) throw new RangeError("calendar data too large");
  const roots: Component[] = [];
  const stack: Component[] = [];
  let count = 0;
  for (const line of text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    if (!line) continue;
    const prop = parseLine(line);
    if (!prop) continue;
    if (prop.name === "BEGIN") {
      if (++count > MAX_COMPONENTS) throw new RangeError("too many components");
      const c: Component = { name: prop.value.trim().toUpperCase(), props: [], children: [] };
      (stack.length ? stack[stack.length - 1].children : roots).push(c);
      stack.push(c);
    } else if (prop.name === "END") {
      stack.pop();
    } else if (stack.length) {
      stack[stack.length - 1].props.push(prop);
    }
  }
  return roots;
}

const prop = (c: Component, name: string) => c.props.find((p) => p.name === name);
const props = (c: Component, name: string) => c.props.filter((p) => p.name === name);

function* walk(cs: Component[]): Generator<Component> {
  for (const c of cs) {
    yield c;
    yield* walk(c.children);
  }
}

// ---- Times ----

const WINDOWS_ZONES: Record<string, string> = {
  "UTC": "UTC",
  "GMT Standard Time": "Europe/London",
  "W. Europe Standard Time": "Europe/Berlin",
  "Romance Standard Time": "Europe/Paris",
  "Central Europe Standard Time": "Europe/Budapest",
  "Central European Standard Time": "Europe/Warsaw",
  "E. Europe Standard Time": "Europe/Bucharest",
  "FLE Standard Time": "Europe/Kiev",
  "Eastern Standard Time": "America/New_York",
  "Central Standard Time": "America/Chicago",
  "Mountain Standard Time": "America/Denver",
  "Pacific Standard Time": "America/Los_Angeles",
  "India Standard Time": "Asia/Kolkata",
  "China Standard Time": "Asia/Shanghai",
  "Tokyo Standard Time": "Asia/Tokyo",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "Arabian Standard Time": "Asia/Dubai",
  "Egypt Standard Time": "Africa/Cairo",
};

/** An IANA zone for a TZID: IANA names, prefixed ones ("/mozilla.org/…/Europe/Berlin"), common Windows names. */
export function resolveZone(tzid: string | undefined, fallback: string): string {
  if (!tzid) return fallback;
  if (isValidZone(tzid)) return tzid;
  if (WINDOWS_ZONES[tzid]) return WINDOWS_ZONES[tzid];
  const parts = tzid.split("/").filter(Boolean);
  for (let i = 1; i < parts.length; i++) {
    const candidate = parts.slice(i).join("/");
    if (candidate.includes("/") && isValidZone(candidate)) return candidate;
  }
  return fallback;
}

export interface Time {
  ms: number;
  /** The wall date and minute in `zone`, which recurrences step on. */
  date: string;
  minute: number;
  second: number;
  zone: string;
  allDay: boolean;
}

const DATE_RE = /^(\d{4})(\d{2})(\d{2})$/;
const DATETIME_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/;

/** One date or date-time value (RFC 5545 3.3.4–3.3.5). */
function parseTime(value: string, params: Record<string, string>, fallbackZone: string): Time | null {
  const v = value.trim();
  const d = DATE_RE.exec(v);
  if (d) {
    const date = `${d[1]}-${d[2]}-${d[3]}`;
    if (!isRealDate(date)) return null;
    return { ms: wallInstant(date, 0, fallbackZone), date, minute: 0, second: 0, zone: fallbackZone, allDay: true };
  }
  const t = DATETIME_RE.exec(v);
  if (!t) return null;
  const date = `${t[1]}-${t[2]}-${t[3]}`;
  const h = Number(t[4]);
  const mi = Number(t[5]);
  const s = Math.min(Number(t[6]), 59);
  if (!isRealDate(date) || h > 23 || mi > 59) return null;
  const minute = h * 60 + mi;
  if (t[7] === "Z") return { ms: Date.UTC(Number(t[1]), Number(t[2]) - 1, Number(t[3]), h, mi, s), date, minute, second: s, zone: "UTC", allDay: false };
  const zone = resolveZone(params.TZID, fallbackZone);
  return { ms: wallInstantShifted(date, minute, zone) + s * 1000, date, minute, second: s, zone, allDay: false };
}

function isRealDate(date: string): boolean {
  const [y, m, d] = parseDate(date);
  const t = new Date(Date.UTC(y, m - 1, d));
  return y >= 1900 && y <= 2200 && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** DURATION: nominal days (they follow the wall clock) and exact milliseconds. */
export function parseDuration(value: string): { days: number; ms: number } | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim());
  if (!m || value.trim() === "P" || value.trim().endsWith("T")) return null;
  const sign = m[1] === "-" ? -1 : 1;
  const days = (Number(m[2] ?? 0) * 7 + Number(m[3] ?? 0)) * sign;
  const ms = ((Number(m[4] ?? 0) * 60 + Number(m[5] ?? 0)) * 60 + Number(m[6] ?? 0)) * 1000 * sign;
  return { days, ms };
}

// ---- Recurrence ----

type Freq = "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";

interface Rule {
  freq: Freq;
  interval: number;
  count: number | null;
  /** Inclusive end, as an instant, or as a date for all-day events. */
  until: number | null;
  untilDate: string | null;
  byDay: { n: number; wd: number }[];
  byMonthDay: number[];
  byMonth: number[];
  wkst: number;
}

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function parseRule(value: string, start: Time): Rule | null {
  const parts = new Map<string, string>();
  for (const kv of value.split(";")) {
    const [k, v] = kv.split("=");
    if (k && v !== undefined) parts.set(k.trim().toUpperCase(), v.trim().toUpperCase());
  }
  const freq = parts.get("FREQ");
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") return null;
  const num = (s: string | undefined, min: number, max: number) => {
    const n = Number(s);
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  };
  const rule: Rule = {
    freq,
    interval: num(parts.get("INTERVAL"), 1, 1000) ?? 1,
    count: parts.has("COUNT") ? num(parts.get("COUNT"), 1, 100_000) : null,
    until: null,
    untilDate: null,
    byDay: [],
    byMonthDay: [],
    byMonth: [],
    wkst: Math.max(0, WEEKDAYS.indexOf(parts.get("WKST") ?? "MO")),
  };
  const until = parts.get("UNTIL");
  if (until) {
    const t = parseTime(until, {}, start.zone);
    if (!t) return null;
    if (t.allDay) rule.untilDate = t.date;
    else rule.until = t.ms;
  }
  for (const d of (parts.get("BYDAY") ?? "").split(",").filter(Boolean)) {
    const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(d);
    if (!m) return null;
    rule.byDay.push({ n: m[1] ? Number(m[1]) : 0, wd: WEEKDAYS.indexOf(m[2]) });
  }
  for (const d of (parts.get("BYMONTHDAY") ?? "").split(",").filter(Boolean)) {
    const n = num(d, -31, 31);
    if (n === null || n === 0) return null;
    rule.byMonthDay.push(n);
  }
  for (const d of (parts.get("BYMONTH") ?? "").split(",").filter(Boolean)) {
    const n = num(d, 1, 12);
    if (n === null) return null;
    rule.byMonth.push(n);
  }
  return rule;
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** The days of one month that a MONTHLY (or YEARLY, per month) rule picks. */
function monthDays(rule: Rule, y: number, m: number, startDay: number): number[] {
  const last = daysInMonth(y, m);
  let picked: number[] | null = null;
  if (rule.byDay.length) {
    const set = new Set<number>();
    for (const { n, wd } of rule.byDay) {
      const all: number[] = [];
      for (let d = 1; d <= last; d++) if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === wd) all.push(d);
      if (n === 0) all.forEach((d) => set.add(d));
      else {
        const d = n > 0 ? all[n - 1] : all[all.length + n];
        if (d !== undefined) set.add(d);
      }
    }
    picked = [...set];
  }
  if (rule.byMonthDay.length) {
    const days = rule.byMonthDay.map((n) => (n > 0 ? n : last + 1 + n)).filter((d) => d >= 1 && d <= last);
    picked = picked ? picked.filter((d) => days.includes(d)) : days;
  }
  if (!picked) picked = startDay <= last ? [startDay] : [];
  return [...new Set(picked)].sort((a, b) => a - b);
}

/** The wall dates of a rule, in order, from the start date on (the start date may not match). */
function* ruleDates(rule: Rule, startDate: string): Generator<string> {
  const [y0, m0, d0] = parseDate(startDate);
  const monthOk = (date: string) => !rule.byMonth.length || rule.byMonth.includes(parseDate(date)[1]);
  const asDate = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
  for (let k = 0; k < MAX_STEPS; k++) {
    switch (rule.freq) {
      case "DAILY": {
        const d = addDays(startDate, k * rule.interval);
        const [y, m, day] = parseDate(d);
        const fromEnd = day - daysInMonth(y, m) - 1;
        const dayOk = !rule.byDay.length || rule.byDay.some((b) => b.wd === weekday(d));
        const mdOk = !rule.byMonthDay.length || rule.byMonthDay.includes(day) || rule.byMonthDay.includes(fromEnd);
        if (dayOk && mdOk && monthOk(d)) yield d;
        break;
      }
      case "WEEKLY": {
        const weekOf = addDays(startDate, -((weekday(startDate) - rule.wkst + 7) % 7));
        const base = addDays(weekOf, k * 7 * rule.interval);
        const wds = rule.byDay.length ? rule.byDay.map((b) => b.wd) : [weekday(startDate)];
        const offsets = [...new Set(wds.map((wd) => (wd - rule.wkst + 7) % 7))].sort((a, b) => a - b);
        for (const off of offsets) {
          const d = addDays(base, off);
          if (d >= startDate && monthOk(d)) yield d;
        }
        break;
      }
      case "MONTHLY": {
        const idx = m0 - 1 + k * rule.interval;
        const y = y0 + Math.floor(idx / 12);
        const m = (idx % 12) + 1;
        if (rule.byMonth.length && !rule.byMonth.includes(m)) break;
        for (const d of monthDays(rule, y, m, d0)) {
          const date = asDate(y, m, d);
          if (date >= startDate) yield date;
        }
        break;
      }
      case "YEARLY": {
        const y = y0 + k * rule.interval;
        for (const m of rule.byMonth.length ? [...rule.byMonth].sort((a, b) => a - b) : [m0]) {
          for (const d of monthDays(rule, y, m, d0)) {
            const date = asDate(y, m, d);
            if (date >= startDate) yield date;
          }
        }
        break;
      }
    }
  }
}

// ---- Events → busy blocks ----

interface Parsed {
  uid: string;
  start: Time;
  /** Nominal calendar days followed by exact milliseconds; all-day events use only days. */
  length: { days: number; ms: number };
  rule: Rule | null;
  exdates: Set<number>;
  exDays: Set<string>;
  rdates: Time[];
  recurrenceId: Time | null;
  blocks: boolean;
  bookingId: string | null;
}

function parseEvent(c: Component, zone: string, self: string | null): Parsed | null {
  const startProp = prop(c, "DTSTART");
  if (!startProp) return null;
  const start = parseTime(startProp.value, startProp.params, zone);
  if (!start) return null;
  let length = { days: start.allDay ? 1 : 0, ms: 0 };
  const endProp = prop(c, "DTEND");
  const durProp = prop(c, "DURATION");
  if (endProp) {
    const end = parseTime(endProp.value, endProp.params, zone);
    if (end && start.allDay && end.allDay) length = { days: Math.max(0, Math.round((Date.parse(end.date) - Date.parse(start.date)) / DAY)), ms: 0 };
    else if (end) length = { days: 0, ms: Math.max(0, end.ms - start.ms) };
  } else if (durProp) {
    const dur = parseDuration(durProp.value);
    if (dur) length = start.allDay ? { days: dur.days, ms: 0 } : { days: Math.max(0, dur.days), ms: Math.max(0, dur.ms) };
  }
  const exdates = new Set<number>();
  const exDays = new Set<string>();
  for (const p of props(c, "EXDATE")) {
    for (const v of p.value.split(",")) {
      const t = parseTime(v, p.params, start.zone);
      if (t?.allDay) exDays.add(t.date);
      else if (t) exdates.add(t.ms);
    }
  }
  const rdates: Time[] = [];
  for (const p of props(c, "RDATE")) {
    if (p.params.VALUE === "PERIOD") continue;
    for (const v of p.value.split(",")) {
      const t = parseTime(v, p.params, start.zone);
      if (t) rdates.push(t);
    }
  }
  const ridProp = prop(c, "RECURRENCE-ID");
  const rruleProp = prop(c, "RRULE");
  const status = prop(c, "STATUS")?.value.trim().toUpperCase();
  const transp = prop(c, "TRANSP")?.value.trim().toUpperCase();
  const declined =
    self !== null &&
    props(c, "ATTENDEE").some((a) => a.value.trim().toLowerCase() === `mailto:${self}` && (a.params.PARTSTAT ?? "").toUpperCase() === "DECLINED");
  return {
    uid: prop(c, "UID")?.value.trim() ?? "",
    start,
    length,
    rule: rruleProp ? parseRule(rruleProp.value, start) : null,
    exdates,
    exDays,
    rdates,
    recurrenceId: ridProp ? parseTime(ridProp.value, ridProp.params, start.zone) : null,
    blocks: status !== "CANCELLED" && transp !== "TRANSPARENT" && !declined,
    bookingId: prop(c, "X-HYPERBOX-BOOKING-ID")?.value.trim() || null,
  };
}

function endOf(e: Parsed, start: Time): number {
  if (start.allDay) return wallInstant(addDays(start.date, e.length.days), 0, start.zone);
  // RFC 5545: add nominal days in the event's zone before exact hours and seconds.
  const afterDays = e.length.days
    ? wallInstantShifted(addDays(start.date, e.length.days), start.minute, start.zone) + start.second * 1000
    : start.ms;
  return afterDays + e.length.ms;
}

/** The start times of an event in [from, to), its exceptions removed. */
function occurrences(e: Parsed, from: number, to: number, replaced: Set<number>, replacedDays: Set<string>): Time[] {
  const out: Time[] = [];
  const skip = (t: Time) => (t.allDay ? e.exDays.has(t.date) || replacedDays.has(t.date) : e.exdates.has(t.ms) || replaced.has(t.ms));
  const push = (t: Time) => {
    if (!skip(t) && t.ms < to && endOf(e, t) > from) out.push(t);
  };
  push(e.start);
  for (const r of e.rdates) push(r);
  const rule = e.rule;
  if (!rule) return out;
  // Dates well before the range only count toward COUNT; no instant is computed for them.
  const margin = e.length.days + Math.ceil(e.length.ms / DAY) + 2;
  const earliest = dateKey(from - margin * DAY, "UTC");
  const latest = addDays(dateKey(to, "UTC"), 2);
  const lastDate = rule.untilDate ?? (rule.until !== null ? addDays(dateKey(rule.until, e.start.zone), 1) : null);
  let n = 1;
  for (const date of ruleDates(rule, e.start.date)) {
    if (date === e.start.date) continue;
    if (rule.count !== null && n >= rule.count) break;
    n++;
    if ((lastDate !== null && date > lastDate) || date > latest) break;
    if (date < earliest) continue;
    const ms = e.start.allDay ? wallInstant(date, 0, e.start.zone) : wallInstantShifted(date, e.start.minute, e.start.zone) + e.start.second * 1000;
    if (rule.until !== null && ms > rule.until) break;
    if (ms >= to) break;
    push({ ...e.start, ms, date });
  }
  return out;
}

export interface IcsOptions {
  /** The zone of floating times and all-day events: the host's. */
  zone: string;
  /** The calendar owner's address: invitations they declined do not block. */
  self?: string | null;
}

/** Busy blocks in [range.start, range.end) from VEVENTs, recurrences expanded. */
export function busyFromIcs(text: string, range: Interval, opts: IcsOptions): Busy[] {
  const self = opts.self ? opts.self.toLowerCase() : null;
  const events: Parsed[] = [];
  for (const c of walk(parseIcs(text))) {
    if (c.name !== "VEVENT") continue;
    const e = parseEvent(c, opts.zone, self);
    if (e) events.push(e);
  }
  const overrides = new Map<string, Parsed[]>();
  for (const e of events) if (e.recurrenceId) overrides.set(e.uid, [...(overrides.get(e.uid) ?? []), e]);
  const out: Busy[] = [];
  const add = (e: Parsed, t: Time) => {
    const block: Busy = { start: t.ms, end: Math.max(endOf(e, t), t.ms) };
    if (e.bookingId) block.bookingId = e.bookingId;
    if (block.end > block.start) out.push(block);
  };
  for (const e of events) {
    if (e.recurrenceId) {
      if (e.blocks) for (const t of occurrences({ ...e, rule: null, rdates: [] }, range.start, range.end, new Set(), new Set())) add(e, t);
      continue;
    }
    if (!e.blocks) continue;
    const ids = (overrides.get(e.uid) ?? []).map((o) => o.recurrenceId as Time);
    const replaced = new Set(ids.filter((t) => !t.allDay).map((t) => t.ms));
    const replacedDays = new Set(ids.filter((t) => t.allDay).map((t) => t.date));
    for (const t of occurrences(e, range.start, range.end, replaced, replacedDays)) add(e, t);
  }
  return out;
}

/** Busy blocks from a VFREEBUSY answer (a CalDAV free-busy-query). */
export function busyFromFreeBusy(text: string, range: Interval): Busy[] {
  const out: Busy[] = [];
  for (const c of walk(parseIcs(text))) {
    if (c.name !== "VFREEBUSY") continue;
    for (const p of props(c, "FREEBUSY")) {
      if ((p.params.FBTYPE ?? "BUSY").toUpperCase() === "FREE") continue;
      for (const period of p.value.split(",")) {
        const [a, b] = period.trim().split("/");
        const start = parseTime(a ?? "", {}, "UTC");
        if (!start || !b) continue;
        let end: number | null = null;
        if (b.startsWith("P") || b.startsWith("+P")) {
          const d = parseDuration(b);
          if (d) end = start.ms + d.days * DAY + d.ms;
        } else {
          end = parseTime(b, {}, "UTC")?.ms ?? null;
        }
        if (end !== null && end > start.ms && end > range.start && start.ms < range.end) out.push({ start: start.ms, end });
      }
    }
  }
  return out;
}

// ---- Writing ----

function escapeText(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** A parameter value: no quotes or control characters; quoted when it holds , ; or :. */
function paramValue(s: string): string {
  const clean = s.replace(/["\u0000-\u001F\u007F]/g, "").slice(0, 200);
  return /[,;:]/.test(clean) ? `"${clean}"` : clean;
}

/** Folds a content line at 75 octets without splitting a UTF-8 sequence. */
export function fold(line: string): string {
  const enc = new TextEncoder();
  const out: string[] = [];
  let cur = "";
  let size = 0;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    if (size + n > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = "";
      size = 0;
    }
    cur += ch;
    size += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

export interface Person {
  name: string;
  email: string;
}

export interface IcsEvent {
  uid: string;
  sequence: number;
  start: number;
  end: number;
  summary: string;
  description: string;
  location: string;
  organizer: Person;
  attendees: Person[];
  bookingId: string | null;
  url: string | null;
  status: "CONFIRMED" | "CANCELLED";
  stamp: number;
}

/** A VCALENDAR with one VEVENT. `method` is set for files sent to people (PUBLISH). */
export function icsCalendar(e: IcsEvent, method: "PUBLISH" | null): string {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Hyperbox//Booking//EN", "CALSCALE:GREGORIAN"];
  if (method) lines.push(`METHOD:${method}`);
  lines.push(
    "BEGIN:VEVENT",
    `UID:${e.uid}`,
    `SEQUENCE:${e.sequence}`,
    `DTSTAMP:${icsStamp(e.stamp)}`,
    `DTSTART:${icsStamp(e.start)}`,
    `DTEND:${icsStamp(e.end)}`,
    `SUMMARY:${escapeText(e.summary)}`,
    `STATUS:${e.status}`,
  );
  if (e.description) lines.push(`DESCRIPTION:${escapeText(e.description)}`);
  if (e.location) lines.push(`LOCATION:${escapeText(e.location)}`);
  if (e.url) lines.push(`URL:${e.url}`);
  lines.push(`ORGANIZER;CN=${paramValue(e.organizer.name)}:mailto:${e.organizer.email}`);
  for (const a of e.attendees) {
    lines.push(`ATTENDEE;CN=${paramValue(a.name)};ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a.email}`);
  }
  if (e.bookingId) lines.push(`X-HYPERBOX-BOOKING-ID:${e.bookingId}`);
  lines.push("END:VEVENT", "END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}
