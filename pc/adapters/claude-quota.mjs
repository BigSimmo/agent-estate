export const CLAUDE_QUOTA_EXIT = 75;

// The retry may replay the task. Require a standalone CLI refusal and preserve
// the normal failure path when there is evidence that the turn may have run.
const NOTICE = /^you['’]ve hit your (?:(?:\d{1,2}-hour|weekly|session|usage) )?limit(?:\s*[·;]\s*resets\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?(?:\s*\([A-Za-z0-9_+/.-]{1,64}\))?))?$/i;

export function claudeQuotaNotice({ exitCode, timedOut, stdout, stderr }) {
  if (exitCode !== 1 || timedOut) return null;
  const output = [stdout, stderr].map((stream) => String(stream ?? "").trim()).filter(Boolean);
  if (output.length !== 1) return null;
  const match = NOTICE.exec(output[0]);
  return match ? match[1]?.trim() ?? "" : null;
}
