const DAY = 86_400_000;
export const DEFAULT_CAP_AUD = 60;
// The one place the monthly cap is resolved. Alert-only: nothing stops or blocks at the cap.
export function spendCapAud(env = process.env) {
  const raw = env?.PAPERCLIP_SPEND_CAP_AUD;
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  const rounded = Number(value.toFixed(2));
  return Number.isFinite(rounded) && rounded > 0 ? rounded : DEFAULT_CAP_AUD;
}
export const JOB_ID = 'paperclip-spend-meter';
const RBA = 'https://www.rba.gov.au/rss/rss-cb-exchange-rates.xml';
const SERVICES = ['Railway', 'Cloudflare', 'GCP Paperclip VM', 'OpenAI', 'Composio', 'Nous', 'Browser Use', 'TinyFish'];
const money = value => typeof value === 'number' && Number.isFinite(value);
const aud = value => `AUD ${value.toFixed(2)}`;

export function spendPeriod(nowMs) {
  const date = new Date(nowMs + DAY / 3).toISOString().slice(0, 10);
  const month = date.slice(0, 7);
  const start = Date.parse(`${month}-01T00:00:00+08:00`);
  const end = Date.parse(`${month}-01T00:00:00Z`);
  const last = new Date(end);
  last.setUTCMonth(last.getUTCMonth() + 1);
  return { date, month, start, end: last.getTime() - DAY / 3, nowMs };
}

export function parseRbaRate(xml, period) {
  const match = xml.match(/<title[^>]*>AU: ([0-9]+\.[0-9]+) USD = 1 AUD (\d{4}-\d{2}-\d{2}) RBA /);
  if (!match) return null;
  const age = Date.parse(period.date) - Date.parse(match[2]);
  const rate = Number(match[1]);
  return age >= 0 && age <= 7 * DAY && money(rate) && rate > 0 ? { rate, date: match[2] } : null;
}

export function summarizeSpend(period, readings, fx, cap = spendCapAud()) {
  const days = (period.end - period.start) / DAY;
  const elapsed = (period.nowMs - period.start) / DAY;
  const rows = SERVICES.map(service => {
    const row = readings[service];
    const amounts = row?.amounts;
    if (!Array.isArray(amounts) || !amounts.length ||
        amounts.some(entry => !money(entry?.amount) || !['AUD', 'USD'].includes(entry.currency))) {
      return { service, note: row?.note ?? 'No verified calendar-month billing data' };
    }
    if (!fx && amounts.some(({ currency }) => currency === 'USD')) {
      return { service, note: 'USD amount excluded because a current RBA rate was unavailable' };
    }
    const convert = ({ amount, currency }) => currency === 'USD' ? amount / fx.rate : amount;
    const spent = amounts.reduce((total, entry) => total + convert(entry), 0);
    // Forecast recurring fees and posted charges as fixed. Project calendar usage after one full day.
    const forecast = amounts.reduce((total, entry) => {
      const value = convert(entry);
      if (money(entry.projected)) return total + convert({ ...entry, amount: entry.projected });
      return total + (entry.runRate && elapsed >= 1 && value > 0 ? value * days / elapsed : value);
    }, 0);
    return { service, spent, forecast, note: row.note, complete: row.complete === true };
  });
  const counted = rows.filter(row => money(row.spent));
  const total = counted.length ? counted.reduce((sum, row) => sum + row.spent, 0) : null;
  const forecast = counted.length ? Number(counted.reduce((sum, row) => sum + row.forecast, 0).toFixed(2)) : null;
  const complete = rows.every(row => row.complete);
  const prefix = complete ? 'Month to date' : 'Partial month-to-date total';
  const summary = total === null ? 'No verified spend total available.' :
    `${prefix} **${aud(total)}**. Month-end forecast for measured spend **${aud(forecast)} / ${aud(cap)}**.`;
  return { period, rows, total, forecast, fx, summary, cap };
}

// The stable machine-readable reading (read by tools/spend-meter/spend_reading.py). Unknown is null, never 0.
function spendReadingLine(meter) {
  const cents = value => money(value) ? Number(value.toFixed(2)) : null;
  return `<!-- spend-reading ${JSON.stringify({
    v: 1, month: meter.period.month, aud: cents(meter.total), cap_aud: cents(meter.cap ?? spendCapAud()),
    complete: meter.rows.every(row => row.complete === true), as_of: new Date(meter.period.nowMs).toISOString(),
  })} -->`;
}

export function spendDocument(meter) {
  const lines = [`# Spend meter · ${meter.period.date} Perth`, '', meter.summary, '',
    `Read at ${new Date(meter.period.nowMs).toISOString()}.`];
  if (meter.fx) lines.push(`RBA ${meter.fx.date} · 1 AUD = ${meter.fx.rate} USD. Conversion is indicative.`);
  lines.push(`<!-- spend-forecast-aud=${meter.forecast ?? 'unknown'} -->`,
    `<!-- spend-cap-aud=${Number((meter.cap ?? spendCapAud()).toFixed(2))} -->`,
    spendReadingLine(meter), '', ...meter.rows.map(row => `- **${row.service}** · ${money(row.spent) ? `${aud(row.spent)} counted. ` : ''}${row.note ?? ''}`));
  return lines.join('\n') + '\n';
}

export async function collectSpend(nowMs, readers, fetcher = fetch) {
  const period = spendPeriod(nowMs);
  const fxPromise = Promise.resolve().then(async () => {
    const response = await fetcher(RBA, { signal: AbortSignal.timeout(8_000), redirect: 'error' });
    return response.ok ? parseRbaRate(await response.text(), period) : null;
  }).catch(() => null);
  const results = await Promise.all(SERVICES.map(async service => {
    try {
      return [service, await readers[service]?.(period)];
    } catch {
      return [service, { note: 'Read failed. Check access and provider response.' }];
    }
  }));
  return summarizeSpend(period, Object.fromEntries(results), await fxPromise);
}

export async function publishSpend({ call, companyPath, issueId, projectId, meter, dryRun }) {
  const key = `spend-meter-${meter.period.date}`;
  const documentPath = `/api/issues/${encodeURIComponent(issueId)}/documents/${key}`;
  if (dryRun) return meter.summary;
  const existing = await call('GET', documentPath);
  if (existing.statusCode === 404) {
    // Preserve the first daily reading, even if the runner restarts after an uncertain write.
    await call('PUT', documentPath, {
      title: `Spend meter · ${meter.period.date}`, format: 'markdown', body: spendDocument(meter), baseRevisionId: null,
    });
  }
  const saved = existing.statusCode === 200 ? existing : await call('GET', documentPath);
  if (saved.statusCode !== 200 || saved.json?.key !== key) throw new Error('Could not verify spend document');
  const summary = saved.json.body?.split('\n')[2];
  const amount = /^<!-- spend-forecast-aud=(unknown|-?\d+(?:\.\d{1,2})?) -->$/m.exec(saved.json.body)?.[1];
  if (!summary || !amount) throw new Error('Spend document has an unexpected format');
  const forecast = amount === 'unknown' ? null : Number(amount);
  // Older documents have no cap marker: fall back to the current setting.
  const markerCap = Number(/^<!-- spend-cap-aud=(\d+(?:\.\d{1,2})?) -->$/m.exec(saved.json.body)?.[1]);
  const cap = markerCap > 0 ? markerCap : (meter.cap ?? spendCapAud());
  for (const [pct, crossed] of [[80, forecast > cap * 0.8], [100, forecast >= cap]]) {
    if (!crossed) continue;
    const title = `Spend forecast · ${meter.period.month} · ${pct}% of AUD ${Number(cap.toFixed(2))}`;
    const query = `${companyPath}/issues?q=${encodeURIComponent(title)}`;
    const find = async () => {
      const result = await call('GET', query);
      const rows = Array.isArray(result.json) ? result.json : result.json?.issues;
      if (result.statusCode !== 200 || !Array.isArray(rows)) throw new Error('Could not reconcile spend alerts');
      return rows.find(issue => issue.title === title && issue.projectId === projectId);
    };
    if (await find()) continue;
    await call('POST', `${companyPath}/issues`, {
      title, description: `${summary}\n\nReview the spend meter for ${meter.period.date}. Alert only.`,
      status: 'todo', projectId, assigneeAgentId: null, assigneeUserId: null, kvLabels: { needs: 'josh' },
    });
    const alert = await find();
    if (!alert || alert.assigneeAgentId || alert.assigneeUserId || alert.kvLabels?.needs !== 'josh') {
      throw new Error('Could not verify unassigned spend alert and label');
    }
  }
  return summary;
}
