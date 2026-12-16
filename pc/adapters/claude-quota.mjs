export const CLAUDE_QUOTA_EXIT = 75;

// The retry may replay the task. Require a standalone CLI refusal and preserve
// the normal failure path when there is evidence that the turn may have run.
const NOTICE = /^you['’]ve hit your (?:(?:\d{1,2}-hour|weekly|session|usage) )?limit(?:\s*[·;]\s*resets\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?(?:\s*\([A-Za-z0-9_+/.-]{1,64}\))?))?$/i;

// Perth observes UTC+8 year-round. Never guess a date from a different zone.
const WEEKLY = /^you['\u2019]ve hit your weekly limit[ \t]*[\u00b7;][ \t]*resets (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([1-9]|[12]\d|3[01]), (1[0-2]|[1-9])(?::([0-5]\d))?[ \t]*(am|pm) \(Australia\/Perth\)$/i;

function weeklyReset(match, nowMs) {
  const month = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(match[1].toLowerCase());
  const day = Number(match[2]);
  const hour = Number(match[3]) % 12 + (match[5].toLowerCase() === "pm" ? 12 : 0);
  const offset = 8 * 3600_000;
  const year = new Date(nowMs + offset).getUTCFullYear();
  for (const y of [year, year + 1]) {
    const local = new Date(Date.UTC(y, month, day, hour, Number(match[4] || 0)));
    if (local.getUTCMonth() !== month) continue;
    const reset = local.getTime() - offset;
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
  return match ? match[1]?.trim() ?? "" : null;
}
