const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

// The two grammars use the same capture order for calendar and offset checks.
const CSV_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?)?(?: *(Z|UTC|GMT|(?:(?:UTC|GMT) *)?([+-])(\d{2})(?::?(\d{2}))?))?$/i;

/** Bare dates and times follow canonical migration and use UTC. */
export function parseCsvTimestamp(raw: string | undefined): Date | null {
  if (!raw) return null;
  const parts = CSV_TIMESTAMP.exec(raw);
  // A bare numeric suffix on a day (2026-03-01-01) is ambiguous.
  if (parts && !parts[4] && /^[+-]/.test(parts[8] ?? "")) return null;
  return fromParts(parts);
}

/** Parses `YYYY-MM-DDTHH:mm:ss(.sss)?(Z|±HH:MM)`, rejecting any date that would roll over. */
export function parseStrictIsoTimestamp(raw: string): Date | null {
  return fromParts(ISO_TIMESTAMP.exec(raw));
}

function fromParts(m: RegExpExecArray | null): Date | null {
  if (m === null) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4] ?? 0);
  const minute = Number(m[5] ?? 0);
  const second = Number(m[6] ?? 0);
  const ms = Number(m[7]?.padEnd(3, "0") ?? 0);
  const offsetHour = Number(m[10] ?? 0);
  const offsetMinute = Number(m[11] ?? 0);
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
  if (offsetMs !== 0) local.setTime(local.getTime() - offsetMs);
  return local;
}
