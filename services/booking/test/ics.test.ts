import { test } from "node:test";
import assert from "node:assert/strict";
import { busyFromFreeBusy, busyFromIcs, fold, icsCalendar, parseDuration, parseIcs, resolveZone } from "../src/calendars/ics.ts";

const at = (s: string) => Date.parse(s);
const iso = (ms: number) => new Date(ms).toISOString().replace(".000", "");
const range = { start: at("2026-01-01T00:00:00Z"), end: at("2027-01-01T00:00:00Z") };

function cal(...events: string[][]): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flatMap((e) => ["BEGIN:VEVENT", ...e, "END:VEVENT"]), "END:VCALENDAR"].join("\r\n");
}

function starts(text: string, r = range, zone = "Europe/Berlin", self?: string): string[] {
  return busyFromIcs(text, r, { zone, self }).map((b) => iso(b.start)).sort();
}

test("parser: folded lines, quoted parameters, nested components", () => {
  const text = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Long\r\n  title\r\nATTENDEE;CN=\"Doe, Jane\";PARTSTAT=ACCEPTED:mailto:jane@example.com\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  const [root] = parseIcs(text);
  const ev = root.children[0];
  assert.equal(ev.name, "VEVENT");
  assert.equal(ev.props[0].value, "Long title");
  assert.deepEqual(ev.props[1].params, { CN: "Doe, Jane", PARTSTAT: "ACCEPTED" });
  assert.equal(ev.props[1].value, "mailto:jane@example.com");
});

test("times: UTC, TZID, floating and all-day events", () => {
  const text = cal(
    ["UID:a", "DTSTART:20261125T140000Z", "DTEND:20261125T150000Z"],
    ["UID:b", "DTSTART;TZID=Europe/Berlin:20261125T090000", "DURATION:PT30M"],
    ["UID:c", "DTSTART:20261125T120000", "DTEND:20261125T123000"],
    ["UID:d", "DTSTART;VALUE=DATE:20261126", "DTEND;VALUE=DATE:20261127"],
  );
  const blocks = busyFromIcs(text, range, { zone: "America/New_York" }).sort((x, y) => x.start - y.start);
  assert.deepEqual(blocks.map((b) => [iso(b.start), iso(b.end)]), [
    ["2026-11-25T08:00:00Z", "2026-11-25T08:30:00Z"],
    ["2026-11-25T14:00:00Z", "2026-11-25T15:00:00Z"],
    ["2026-11-25T17:00:00Z", "2026-11-25T17:30:00Z"], // floating: the host's zone
    ["2026-11-26T05:00:00Z", "2026-11-27T05:00:00Z"], // all day in New York
  ]);
});

test("free, canceled and declined events do not block; the booking marker is kept", () => {
  const text = cal(
    ["UID:a", "DTSTART:20261125T140000Z", "DTEND:20261125T150000Z", "TRANSP:TRANSPARENT"],
    ["UID:b", "DTSTART:20261125T140000Z", "DTEND:20261125T150000Z", "STATUS:CANCELLED"],
    ["UID:c", "DTSTART:20261125T140000Z", "DTEND:20261125T150000Z", "ATTENDEE;PARTSTAT=DECLINED:mailto:Host@Example.com"],
    ["UID:d", "DTSTART:20261125T160000Z", "DTEND:20261125T163000Z", "X-HYPERBOX-BOOKING-ID:bk1"],
  );
  const blocks = busyFromIcs(text, range, { zone: "UTC", self: "host@example.com" });
  assert.deepEqual(blocks, [{ start: at("2026-11-25T16:00:00Z"), end: at("2026-11-25T16:30:00Z"), bookingId: "bk1" }]);
});

test("weekly rule with BYDAY and COUNT keeps 09:00 Berlin across spring forward", () => {
  const text = cal(["UID:w", "DTSTART;TZID=Europe/Berlin:20260323T090000", "DTEND;TZID=Europe/Berlin:20260323T100000", "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=5"]);
  assert.deepEqual(starts(text), [
    "2026-03-23T08:00:00Z", "2026-03-25T08:00:00Z", "2026-03-27T08:00:00Z",
    "2026-03-30T07:00:00Z", "2026-04-01T07:00:00Z", // CEST
  ]);
});

test("weekly rule every 2 weeks; New York fall back", () => {
  const text = cal(["UID:w", "DTSTART;TZID=America/New_York:20261019T090000", "DURATION:PT1H", "RRULE:FREQ=WEEKLY;INTERVAL=2;UNTIL=20261201T000000Z"]);
  assert.deepEqual(starts(text), ["2026-10-19T13:00:00Z", "2026-11-02T14:00:00Z", "2026-11-16T14:00:00Z", "2026-11-30T14:00:00Z"]);
});

test("daily rule with UNTIL and EXDATE", () => {
  const text = cal([
    "UID:d", "DTSTART;TZID=Europe/Berlin:20261124T120000", "DTEND;TZID=Europe/Berlin:20261124T123000",
    "RRULE:FREQ=DAILY;UNTIL=20261127T110000Z", "EXDATE;TZID=Europe/Berlin:20261125T120000",
  ]);
  assert.deepEqual(starts(text), ["2026-11-24T11:00:00Z", "2026-11-26T11:00:00Z", "2026-11-27T11:00:00Z"]);
});

test("monthly rules: the 2nd Tuesday, the last day, and the 31st that skips short months", () => {
  const r = { start: at("2026-01-01T00:00:00Z"), end: at("2026-05-01T00:00:00Z") };
  const second = cal(["UID:m", "DTSTART:20260113T100000Z", "DURATION:PT1H", "RRULE:FREQ=MONTHLY;BYDAY=2TU"]);
  assert.deepEqual(starts(second, r, "UTC"), ["2026-01-13T10:00:00Z", "2026-02-10T10:00:00Z", "2026-03-10T10:00:00Z", "2026-04-14T10:00:00Z"]);
  const last = cal(["UID:m", "DTSTART:20260131T100000Z", "DURATION:PT1H", "RRULE:FREQ=MONTHLY;BYMONTHDAY=-1"]);
  assert.deepEqual(starts(last, r, "UTC"), ["2026-01-31T10:00:00Z", "2026-02-28T10:00:00Z", "2026-03-31T10:00:00Z", "2026-04-30T10:00:00Z"]);
  const day31 = cal(["UID:m", "DTSTART:20260131T100000Z", "DURATION:PT1H", "RRULE:FREQ=MONTHLY"]);
  assert.deepEqual(starts(day31, r, "UTC"), ["2026-01-31T10:00:00Z", "2026-03-31T10:00:00Z"]);
  const lastFriday = cal(["UID:m", "DTSTART:20260130T100000Z", "DURATION:PT1H", "RRULE:FREQ=MONTHLY;BYDAY=-1FR;COUNT=3"]);
  assert.deepEqual(starts(lastFriday, r, "UTC"), ["2026-01-30T10:00:00Z", "2026-02-27T10:00:00Z", "2026-03-27T10:00:00Z"]);
});

test("a RECURRENCE-ID override moves one instance; a canceled override removes it", () => {
  const text = cal(
    ["UID:x", "DTSTART:20261123T100000Z", "DURATION:PT1H", "RRULE:FREQ=DAILY;COUNT=4"],
    ["UID:x", "RECURRENCE-ID:20261124T100000Z", "DTSTART:20261124T150000Z", "DURATION:PT1H"],
    ["UID:x", "RECURRENCE-ID:20261125T100000Z", "DTSTART:20261125T100000Z", "DURATION:PT1H", "STATUS:CANCELLED"],
  );
  assert.deepEqual(starts(text, range, "UTC"), ["2026-11-23T10:00:00Z", "2026-11-24T15:00:00Z", "2026-11-26T10:00:00Z"]);
});

test("a rule that began years ago expands only inside the range", () => {
  const text = cal(["UID:old", "DTSTART;TZID=Europe/Berlin:20100104T090000", "DURATION:PT1H", "RRULE:FREQ=WEEKLY;BYDAY=MO"]);
  const r = { start: at("2026-11-23T00:00:00Z"), end: at("2026-12-01T00:00:00Z") };
  assert.deepEqual(starts(text, r), ["2026-11-23T08:00:00Z", "2026-11-30T08:00:00Z"]);
});

test("unknown or broken values are skipped, never thrown", () => {
  const text = cal(["UID:a", "DTSTART:garbage"], ["UID:b", "DTSTART:20261125T140000Z", "RRULE:FREQ=SECONDLY"], ["UID:c", "DTSTART:20261325T140000Z"]);
  assert.deepEqual(busyFromIcs(text, range, { zone: "UTC" }), []);
});

test("VFREEBUSY periods; FREE ones are skipped", () => {
  const text = [
    "BEGIN:VCALENDAR", "BEGIN:VFREEBUSY",
    "FREEBUSY;FBTYPE=BUSY:20261125T140000Z/20261125T150000Z,20261125T160000Z/PT30M",
    "FREEBUSY;FBTYPE=FREE:20261125T170000Z/20261125T180000Z",
    "FREEBUSY:20261125T190000Z/20261125T193000Z",
    "END:VFREEBUSY", "END:VCALENDAR",
  ].join("\r\n");
  assert.deepEqual(busyFromFreeBusy(text, range).map((b) => [iso(b.start), iso(b.end)]), [
    ["2026-11-25T14:00:00Z", "2026-11-25T15:00:00Z"],
    ["2026-11-25T16:00:00Z", "2026-11-25T16:30:00Z"],
    ["2026-11-25T19:00:00Z", "2026-11-25T19:30:00Z"],
  ]);
});

test("zones: prefixed TZIDs and Windows names", () => {
  assert.equal(resolveZone("/mozilla.org/20050126_1/Europe/Berlin", "UTC"), "Europe/Berlin");
  assert.equal(resolveZone("W. Europe Standard Time", "UTC"), "Europe/Berlin");
  assert.equal(resolveZone("Nowhere/Land", "Asia/Tokyo"), "Asia/Tokyo");
});

test("durations", () => {
  assert.deepEqual(parseDuration("PT1H30M"), { days: 0, ms: 5_400_000 });
  assert.deepEqual(parseDuration("P1W"), { days: 7, ms: 0 });
  assert.equal(parseDuration("P"), null);
  assert.equal(parseDuration("PT"), null);
});

for (const [date, duration, end] of [
  ["20260328", "P1D", "2026-03-29T07:00:00Z"],
  ["20261024", "P1D", "2026-10-25T08:00:00Z"],
  ["20260328", "P1DT2H", "2026-03-29T09:00:00Z"],
  ["20260325", "P1W", "2026-04-01T07:00:00Z"],
]) {
  test(`timed ${duration} from ${date} keeps nominal days across DST`, () => {
    const text = cal(["UID:nominal", `DTSTART;TZID=Europe/Berlin:${date}T090000`, `DURATION:${duration}`]);
    const blocks = busyFromIcs(text, range, { zone: "UTC" });
    assert.equal(blocks.length, 1);
    assert.equal(iso(blocks[0].end), end);
  });
}

test("each recurring DURATION has its own nominal day length", () => {
  const text = cal(["UID:daily", "DTSTART;TZID=Europe/Berlin:20260327T090000", "DURATION:P1D", "RRULE:FREQ=DAILY;COUNT=4"]);
  assert.deepEqual(busyFromIcs(text, range, { zone: "UTC" }).map((b) => iso(b.end)), [
    "2026-03-28T08:00:00Z", "2026-03-29T07:00:00Z", "2026-03-30T07:00:00Z", "2026-03-31T07:00:00Z",
  ]);
});

test("PT24H and a recurring DTEND keep their exact duration", () => {
  const exact = cal(["UID:hours", "DTSTART;TZID=Europe/Berlin:20260328T090000", "DURATION:PT24H"]);
  assert.equal(iso(busyFromIcs(exact, range, { zone: "UTC" })[0].end), "2026-03-29T08:00:00Z");
  const recurring = cal(["UID:exact", "DTSTART;TZID=Europe/Berlin:20260327T090000", "DTEND;TZID=Europe/Berlin:20260328T090000", "RRULE:FREQ=DAILY;COUNT=3"]);
  assert.deepEqual(busyFromIcs(recurring, range, { zone: "UTC" }).map((b) => iso(b.end)), [
    "2026-03-28T08:00:00Z", "2026-03-29T08:00:00Z", "2026-03-30T07:00:00Z",
  ]);
});

test("UTC and all-day nominal durations retain their endpoints", () => {
  const utc = cal(["UID:utc", "DTSTART:20260328T090000Z", "DURATION:P1D"]);
  assert.equal(iso(busyFromIcs(utc, range, { zone: "UTC" })[0].end), "2026-03-29T09:00:00Z");
  const allDay = cal(["UID:date", "DTSTART;VALUE=DATE:20260329", "DURATION:P1D"]);
  assert.deepEqual(busyFromIcs(allDay, range, { zone: "Europe/Berlin" }).map((b) => [iso(b.start), iso(b.end)]), [
    ["2026-03-28T23:00:00Z", "2026-03-29T22:00:00Z"],
  ]);
});

test("writer: escaping, folding at 75 octets, and a round trip with the marker", () => {
  const text = icsCalendar(
    {
      uid: "bk1@hyperbox", sequence: 0, start: at("2026-11-25T14:00:00Z"), end: at("2026-11-25T14:30:00Z"),
      summary: "Intro; call, with Lina", description: "Line one\nLine two — ".repeat(5), location: "Room 1",
      organizer: { name: "Host \"Q\"", email: "host@example.com" }, attendees: [{ name: "Haddad, Lina", email: "lina@example.com" }],
      bookingId: "bk1", url: null, status: "CONFIRMED", stamp: at("2026-11-20T00:00:00Z"),
    },
    "PUBLISH",
  );
  for (const line of text.split("\r\n")) assert.ok(new TextEncoder().encode(line).length <= 75, line);
  assert.ok(text.includes(String.raw`SUMMARY:Intro\; call\, with Lina`));
  assert.match(text, /ATTENDEE;CN="Haddad, Lina";/);
  assert.match(text, /ORGANIZER;CN=Host Q:mailto:host@example.com/);
  assert.match(text, /METHOD:PUBLISH/);
  const [block] = busyFromIcs(text, range, { zone: "UTC" });
  assert.deepEqual(block, { start: at("2026-11-25T14:00:00Z"), end: at("2026-11-25T14:30:00Z"), bookingId: "bk1" });
  assert.equal(parseIcs(text)[0].children[0].props.find((p) => p.name === "SUMMARY")?.value, String.raw`Intro\; call\, with Lina`);
  assert.equal(fold("x".repeat(80)).split("\r\n ").map((l) => l.length).join(","), "75,5");
});

