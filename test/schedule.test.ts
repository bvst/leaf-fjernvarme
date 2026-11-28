import { describe, expect, it } from "vitest";
import { dueRuns, nextRun, runsAround, type Schedule } from "../src/schedule";
import { localParts, localToUtc } from "../src/time";

const weekdays: Schedule = { id: 1, days: [1, 2, 3, 4, 5], time: "07:15", enabled: true, lead_min: 10 };
const iso = (ms: number) => new Date(ms).toISOString();

describe("Europe/Oslo-tid", () => {
  it("vintertid er UTC+1", () => {
    expect(iso(localToUtc(2026, 12, 1, 7, 15))).toBe("2026-12-01T06:15:00.000Z");
  });
  it("sommertid er UTC+2", () => {
    expect(iso(localToUtc(2026, 6, 1, 7, 15))).toBe("2026-06-01T05:15:00.000Z");
  });
  it("dagen før og etter overgang til sommertid (28. mars 2027)", () => {
    expect(iso(localToUtc(2027, 3, 26, 7, 15))).toBe("2027-03-26T06:15:00.000Z"); // fredag, vinter
    expect(iso(localToUtc(2027, 3, 29, 7, 15))).toBe("2027-03-29T05:15:00.000Z"); // mandag, sommer
  });
  it("dagen før og etter overgang til vintertid (25. oktober 2026)", () => {
    expect(iso(localToUtc(2026, 10, 23, 7, 15))).toBe("2026-10-23T05:15:00.000Z"); // fredag, sommer
    expect(iso(localToUtc(2026, 10, 26, 7, 15))).toBe("2026-10-26T06:15:00.000Z"); // mandag, vinter
  });
  it("tid som ikke finnes (02:30 natt til sommertid) flyttes til 03:30", () => {
    const t = localToUtc(2027, 3, 28, 2, 30);
    const p = localParts(t);
    expect([p.h, p.mi]).toEqual([3, 30]);
  });
  it("tvetydig tid (02:30 natt til vintertid) gir første forekomst (sommertid)", () => {
    expect(iso(localToUtc(2026, 10, 25, 2, 30))).toBe("2026-10-25T00:30:00.000Z");
  });
});

describe("tidsplan", () => {
  it("sender 10 min før, i lokal tid, også rett etter sommertid", () => {
    const [run] = runsAround(weekdays, Date.parse("2027-03-29T03:00:00Z"), 0, 0);
    expect(run.localDate).toBe("2027-03-29");
    expect(iso(run.targetAt)).toBe("2027-03-29T05:15:00.000Z");
    expect(iso(run.triggerAt)).toBe("2027-03-29T05:05:00.000Z");
    expect(iso(run.expiresAt)).toBe("2027-03-29T05:20:00.000Z");
  });
  it("kjører ikke i helgen", () => {
    expect(runsAround(weekdays, Date.parse("2026-11-28T05:00:00Z"), 0, 0)).toEqual([]); // lørdag
  });
  it("er forfalt mellom utløser og utløp, ellers ikke", () => {
    const mon = "2026-11-30";
    expect(dueRuns([weekdays], Date.parse(`${mon}T06:04:00Z`))).toHaveLength(0); // 07:04 lokal
    expect(dueRuns([weekdays], Date.parse(`${mon}T06:05:00Z`))).toHaveLength(1); // 07:05
    expect(dueRuns([weekdays], Date.parse(`${mon}T06:19:59Z`))).toHaveLength(1); // 07:19:59
    expect(dueRuns([weekdays], Date.parse(`${mon}T06:20:00Z`))).toHaveLength(0); // for sent
  });
  it("utløser kvelden før for en plan rett etter midnatt", () => {
    const s: Schedule = { id: 2, days: [2], time: "00:05", enabled: true, lead_min: 10 }; // tirsdag 00:05
    const due = dueRuns([s], Date.parse("2026-11-30T22:56:00Z")); // mandag 23:56 lokal
    expect(due).toHaveLength(1);
    expect(due[0].localDate).toBe("2026-12-01");
  });
  it("finner neste kjøring over helgen", () => {
    const n = nextRun([weekdays], Date.parse("2026-11-28T12:00:00Z")); // lørdag
    expect(n?.localDate).toBe("2026-11-30");
  });
  it("avslått plan gir ingen kjøringer", () => {
    expect(nextRun([{ ...weekdays, enabled: false }], Date.now())).toBeNull();
  });
});
