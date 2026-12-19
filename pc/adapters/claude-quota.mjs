export const CLAUDE_QUOTA_EXIT = 75;

// The retry may replay the task. Require a standalone CLI refusal and preserve
// the normal failure path when there is evidence that the turn may have run.
const DATE_RE = [
  ["Jan(?:uary)?|Mar(?:ch)?|May|Jul(?:y)?|Aug(?:ust)?|Oct(?:ober)?|Dec(?:ember)?", "0?[1-9]|[12]\\d|3[01]"],
  ["Apr(?:il)?|Jun(?:e)?|Sep(?:t(?:ember)?)?|Nov(?:ember)?", "0?[1-9]|[12]\\d|30"],
  // No year is supplied. A leap day is a possible label, not a promise of availability.
  ["Feb(?:ruary)?", "0?[1-9]|[12]\\d"],
].map(([month, day]) => `(?:(?:${month})[ \\t]+(?:${day})|(?:${day})[ \\t]+(?:${month}))`).join("|");
const TIME_RE = "(?:(?:0?[1-9]|1[0-2])(?::[0-5]\\d)?[ \\t]*(?:am|pm)|(?:[01]?\\d|2[0-3])(?::[0-5]\\d)?[ \\t]*)";
const TZ_RE = "(?:[ \\t]*\\([A-Za-z0-9_+/.-]{1,64}\\))?";
const RESET_RE = `(?:(?:${DATE_RE})(?:(?:,[ \\t]*|[ \\t]+(?:at[ \\t]+)?)${TIME_RE})?|${TIME_RE})${TZ_RE}`;
const NOTICE = new RegExp(
  `^you['’]ve hit your (?:(?:\\d{1,2}-hour|weekly|session|usage) )?limit(?:[ \\t]*[·;,-][ \\t]*resets[ \\t]+(${RESET_RE}))?\\.?$`,
  "i",
);

export function claudeQuotaNotice({ exitCode, timedOut, stdout, stderr }) {
  if (exitCode !== 1 || timedOut) return null;
  const output = [stdout, stderr].map((stream) => String(stream ?? "").trim()).filter(Boolean);
  if (output.length !== 1) return null;
  const match = NOTICE.exec(output[0]);
  return match ? match[1]?.trim() ?? "" : null;
}
