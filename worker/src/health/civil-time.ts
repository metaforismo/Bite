export function civilDateAtTimeZone(timestamp: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(timestamp);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}
export function addCivilDays(value: string, days: number): string { const date = new Date(`${value}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + days); return date.toISOString().slice(0, 10); }
/** Exact first UTC instant whose IANA-local calendar date is `civilDateValue`. */
export function civilDayBoundaryUtc(civilDateValue: string, timeZone: string): number {
  new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
  const anchor = Date.parse(`${civilDateValue}T00:00:00Z`);
  let low = anchor - 36 * 3_600_000, high = anchor + 36 * 3_600_000;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (civilDateAtTimeZone(mid, timeZone) < civilDateValue) low = mid + 1; else high = mid;
  }
  if (civilDateAtTimeZone(low, timeZone) !== civilDateValue) throw new Error("nonexistent_civil_date");
  return low;
}
