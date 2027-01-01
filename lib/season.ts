export type Season = "winter" | "easter" | "halloween";

const DAY_MS = 86_400_000;

/** Easter Sunday (Gregorian), as a UTC day. Anonymous computus. */
export function easterSunday(year: number): number {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const g = Math.floor((8 * b + 13) / 25);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return Date.UTC(year, Math.floor(n / 31) - 1, (n % 31) + 1);
}

/** The theme for a date on the device's own calendar. Both ends are included. */
export function seasonOn(date: Date): Season | null {
  const year = date.getFullYear();
  const day = Date.UTC(year, date.getMonth(), date.getDate());
  if (day >= Date.UTC(year, 11, 1) || day <= Date.UTC(year, 0, 7)) return "winter";
  if (Math.abs(day - easterSunday(year)) <= 7 * DAY_MS) return "easter";
  if (Math.abs(day - Date.UTC(year, 9, 31)) <= 7 * DAY_MS) return "halloween";
  return null;
}
