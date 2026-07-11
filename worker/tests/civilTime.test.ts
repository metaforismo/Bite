import { describe, expect, it } from "vitest";
import { civilDayBoundaryUtc } from "../src/health/civil-time";

describe("IANA civil-day boundaries", () => {
  it("uses exact local midnight rather than UTC midnight or midday approximations", () => {
    expect(new Date(civilDayBoundaryUtc("2026-07-11", "Europe/Rome")).toISOString()).toBe("2026-07-10T22:00:00.000Z");
    expect(new Date(civilDayBoundaryUtc("2026-01-11", "Europe/Rome")).toISOString()).toBe("2026-01-10T23:00:00.000Z");
  });
  it("produces 23-hour and 25-hour days across DST transitions", () => {
    expect(civilDayBoundaryUtc("2026-03-30", "Europe/Rome") - civilDayBoundaryUtc("2026-03-29", "Europe/Rome")).toBe(23 * 3_600_000);
    expect(civilDayBoundaryUtc("2026-10-26", "Europe/Rome") - civilDayBoundaryUtc("2026-10-25", "Europe/Rome")).toBe(25 * 3_600_000);
  });
  it("handles non-whole-hour IANA offsets", () => {
    expect(new Date(civilDayBoundaryUtc("2026-07-11", "Asia/Kathmandu")).toISOString()).toBe("2026-07-10T18:15:00.000Z");
  });
});
