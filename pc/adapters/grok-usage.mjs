/** True only for the CLI's own refusal: "Error: Internal error: {", then JSON with a numeric 402 whose message agrees. */
export function grokOutOfUsage(res) {
  if (!res || res.exitCode === 0 || res.timedOut) return false;
  const text = String(res.stderr || res.stdout || "").trim();
  if (!text.startsWith("Error: Internal error: {")) return false;
  try {
    const { http_status: status, message } = JSON.parse(text.slice(text.indexOf("{")));
    return status === 402 && typeof message === "string" && message.startsWith("API error (status 402 Payment Required)");
  } catch {
    return false;
  }
}
