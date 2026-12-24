export const CLAUDE_QUOTA_EXIT = 75;

// The retry may replay the task. Require a standalone CLI refusal and preserve
// the normal failure path when there is evidence that the turn may have run.
const NOTICE = /^you['’]ve hit your (?:(?:\d{1,2}-hour|weekly|session|usage) )?limit(?:[ \t]*[·;][ \t]*resets[ \t]+(?<reset>(?<hour>\d{1,2})(?::[0-5]\d)?[ \t]*(?<meridiem>am|pm)?(?:[ \t]*\([A-Za-z0-9_+/.-]{1,64}\))?))?$/i;

// A dated weekly reset names its own zone. Never assume one.
const WEEKLY = /^you['\u2019]ve hit your weekly limit[ \t]*[\u00b7;][ \t]*resets (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([1-9]|[12]\d|3[01]), (1[0-2]|[1-9])(?::([0-5]\d))?[ \t]*(am|pm) \(([A-Za-z0-9_+/-]{1,64})\)(?:[ \t]*[\u00b7;][ \t]*out of usage credits)?$/i;

// The wall clock in `zone` at instant `ms`, written as if it were UTC.
function wallClock(format, ms) {
  const part = Object.fromEntries(format.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute);
}

function weeklyReset(match, nowMs) {
  const month = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(match[1].toLowerCase());
  const day = Number(match[2]);
  const hour = Number(match[3]) % 12 + (match[5].toLowerCase() === "pm" ? 12 : 0);
  let format;
  try {
    format = new Intl.DateTimeFormat("en-US", { timeZone: match[6], hourCycle: "h23",
      year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
  } catch {
    return null; // unknown zone
  }
  const year = new Date(nowMs).getUTCFullYear();
  // The zone may still be in the old year, or already in the new one.
  for (const y of [year - 1, year, year + 1]) {
    const local = Date.UTC(y, month, day, hour, Number(match[4] || 0));
    if (new Date(local).getUTCMonth() !== month) continue;
    // Offsets either side of a daylight-saving change. A skipped time matches neither; a repeated one
    // matches both, and the later instant is used so the retry is never early.
    const reset = Math.max(...[-86400_000, 86400_000]
      .map((shift) => local - (wallClock(format, local + shift) - (local + shift)))
      .filter((candidate) => wallClock(format, candidate) === local));
    if (reset > nowMs && reset - nowMs <= 8 * 86400_000) return new Date(reset).toISOString();
  }
  return null;
}

export function claudeQuotaNotice({ exitCode, timedOut, stdout, stderr }, nowMs = Date.now()) {
  if (exitCode !== 1 || timedOut) return null;
  const output = [stdout, stderr].map((stream) => String(stream ?? "").trim()).filter(Boolean);
  if (output.length !== 1) return null;
  const weekly = WEEKLY.exec(output[0]);
  if (weekly) return weeklyReset(weekly, nowMs);
  const match = NOTICE.exec(output[0]);
  if (!match) return null;
  const { reset, hour, meridiem } = match.groups;
  if (!reset) return "";
  const clockHour = Number(hour);
  if (meridiem ? clockHour < 1 || clockHour > 12 : clockHour > 23) return null;
  return reset.trim();
}
