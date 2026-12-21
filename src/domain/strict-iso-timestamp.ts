const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/** Parses `YYYY-MM-DDTHH:mm:ss(.sss)?(Z|±HH:MM)`, rejecting any date that would roll over. */
export function parseStrictIsoTimestamp(raw: string): Date | null {
  const m = ISO_TIMESTAMP.exec(raw);
  if (m === null) return null;
  const [year, month, day, hour, minute, second, ms, offsetHour, offsetMinute] = [
    m[1],
    m[2],
    m[3],
    m[4],
    m[5],
    m[6],
    m[7] ?? "0",
    m[10] ?? "0",
    m[11] ?? "0",
  ].map(Number) as [number, number, number, number, number, number, number, number, number];
  if (hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return null;
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, ms);
  if (
    local.getUTCFullYear() !== year ||
    local.getUTCMonth() !== month - 1 ||
    local.getUTCDate() !== day
  ) {
    return null;
  }
  const offsetMs = (offsetHour * 60 + offsetMinute) * 60_000 * (m[9] === "-" ? -1 : 1);
  return new Date(local.getTime() - offsetMs);
}
