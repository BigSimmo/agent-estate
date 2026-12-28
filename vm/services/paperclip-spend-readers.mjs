import { readFile } from 'node:fs/promises';

const DAY = 86_400_000;
const usd = amount => ({ amount, currency: 'USD' });
const finite = value => typeof value === 'number' && Number.isFinite(value);
const missing = note => ({ note });

async function json(url, headers, body) {
  const response = await fetch(url, {
    headers, method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error('Provider read failed');
  return response.json();
}

async function snapshot(file, period) {
  if (!file) return null;
  const value = JSON.parse(await readFile(file, 'utf8'));
  const age = period.nowMs - Date.parse(value.asOf);
  return value.month === period.month && age >= 0 && age <= DAY ? value : null;
}

export function railwayReading(bill, usage, period) {
  const start = Date.parse(bill?.billingPeriod?.start);
  const end = Date.parse(bill?.billingPeriod?.end);
  if (!finite(usage?.total) || usage.unit !== 'USD' ||
      Date.parse(usage.range?.start) !== period.start || !finite(bill?.currentBill) ||
      !finite(bill.projectedBill) || !(start < end && end > period.nowMs)) {
    throw new Error('Unexpected Railway bill or usage');
  }
  const note = `USD ${usage.total.toFixed(2)} calendar-month usage at list price. `;
  if (start < period.start || start > period.nowMs) {
    return missing(note + 'The verified net bill covers a different billing period.');
  }
  const day = ms => new Date(ms + DAY / 3).toISOString().slice(0, 10);
  return { amounts: [{ ...usd(bill.currentBill), projected: bill.projectedBill }],
    note: note + `Counted the pre-tax net cycle estimate (${day(start)} to ${day(end)}), including the plan fee. Prior cycle overlap is excluded.` };
}

export async function freshestRailway(files, period) {
  let newest = -Infinity;
  let result;
  let unavailable;
  for (const file of files) {
    try {
      const value = await snapshot(file, period);
      if (!value || Date.parse(value.asOf) <= newest) continue;
      const reading = railwayReading(value.bill, value.usage, period);
      if (!reading.amounts) {
        unavailable ??= reading;
        continue;
      }
      newest = Date.parse(value.asOf);
      result = reading;
    } catch {
      unavailable ??= missing('Railway snapshot unreadable or invalid.');
    }
  }
  return result ?? unavailable ?? missing('No fresh Railway connector bill and calendar usage snapshot');
}

export function spendReaders(env = process.env) {
  return {
    'Railway': async period => {
      const hub = env.PAPERCLIP_SPEND_RAILWAY_FILE;
      // The PC and Hub publish independently. Only combine them on the
      // deployed VM, never for a missing or custom workspace configuration.
      const files = hub === '/var/lib/paperclip-spend/railway.json'
        ? [hub, '/var/lib/paperclip-control/railway-spend.json'] : [hub];
      return freshestRailway(files, period);
    },
    'Cloudflare': async period => {
      const account = env.CLOUDFLARE_SPEND_ACCOUNT_ID;
      const key = env.CLOUDFLARE_BILLING_READ_TOKEN;
      if (!key || !/^[a-f0-9]{32}$/i.test(account ?? '')) return missing('Billing Read account access is unavailable');
      const amounts = [];
      const seen = new Set();
      for (let page = 1; page <= 10; page++) {
        const data = await json(`https://api.cloudflare.com/client/v4/accounts/${account}/billing/history?per_page=50&page=${page}`,
          { Authorization: `Bearer ${key}` });
        if (!data.success || !Array.isArray(data.result) || !Number.isSafeInteger(data.result_info?.total_count) ||
            data.result_info.page !== page) throw new Error('Incomplete Cloudflare billing history');
        for (const row of data.result) {
          const at = Date.parse(row.occurred_at);
          if (typeof row.id !== 'string' || seen.has(row.id) || !Number.isFinite(at)) throw new Error('Unexpected billing row');
          seen.add(row.id);
          if (row.type === 'charge' && at >= period.start && at <= period.nowMs) {
            amounts.push({ amount: row.amount, currency: row.currency });
          }
        }
        if (seen.size >= data.result_info.total_count) {
          return { amounts: amounts.length ? amounts : [{ amount: 0, currency: 'AUD' }],
            note: 'Posted charges only. Accrued, unbilled usage and any credits are outside this reading.' };
        }
      }
      throw new Error('Cloudflare billing page limit reached');
    },
    'GCP Paperclip VM': async period => {
      const value = await snapshot(env.PAPERCLIP_VM_COST_FILE, period);
      return finite(value?.aud) && value.complete === true ?
        { amounts: [{ amount: value.aud, currency: 'AUD', runRate: true }], complete: true,
          note: 'Existing Paperclip VM billing export. Estimate follows calendar-month spend rate.' } :
        missing('No fresh, complete Paperclip VM billing export available');
    },
    'OpenAI': async period => {
      const key = env.OPENAI_COSTS_ADMIN_KEY;
      if (!key) return missing('Organization Costs access is unavailable. Usage alerts alone carry no verified MTD amount.');
      const totals = new Map();
      const cursors = new Set();
      const params = new URLSearchParams({ start_time: Math.floor(period.start / 1000),
        end_time: Math.floor(period.nowMs / 1000), bucket_width: '1d', limit: 31 });
      for (let page = 0; page < 10; page++) {
        const data = await json(`https://api.openai.com/v1/organization/costs?${params}`, { Authorization: `Bearer ${key}` });
        if (!Array.isArray(data.data) || typeof data.has_more !== 'boolean') throw new Error('Unexpected costs response');
        for (const bucket of data.data) {
          if (!Array.isArray(bucket.results)) throw new Error('Unexpected costs bucket');
          for (const { amount } of bucket.results) {
            if (!finite(amount?.value) || typeof amount.currency !== 'string') throw new Error('Unexpected costs amount');
            const currency = amount.currency.toUpperCase();
            totals.set(currency, (totals.get(currency) ?? 0) + amount.value);
          }
        }
        if (!data.has_more) {
          const amounts = [...totals].map(([currency, amount]) => ({ amount, currency, runRate: true }));
          return { amounts: amounts.length ? amounts : [{ amount: 0, currency: 'AUD' }], complete: true,
            note: 'Organization API Costs. ChatGPT subscriptions are outside this API.' };
        }
        if (!data.next_page || cursors.has(data.next_page)) throw new Error('Invalid costs cursor');
        cursors.add(data.next_page);
        params.set('page', data.next_page);
      }
      throw new Error('OpenAI costs page limit reached');
    },
    'Composio': async period => {
      const key = env.COMPOSIO_ORG_API_KEY;
      if (!key) return missing('Organization usage access is unavailable');
      const data = await json('https://backend.composio.dev/api/v3.1/org/usage/summary',
        { 'x-org-api-key': key, 'Content-Type': 'application/json' },
        { from: period.start, to: period.nowMs, entity_types: ['tool_calls', 'sessions'] });
      const calls = data.entities?.tool_calls?.event_count;
      const sessions = data.entities?.sessions?.event_count;
      if (!Number.isSafeInteger(calls) || !Number.isSafeInteger(sessions)) throw new Error('Invalid Composio usage');
      return missing(`${calls} tool calls and ${sessions} sessions MTD. The usage API does not return dollar spend.`);
    },
    'Nous': () => missing('Portal Spend CSV is available through the dashboard. No verified unattended monetary feed.'),
    'Browser Use': async () => {
      const key = env.BROWSER_USE_API_KEY;
      if (!key) return missing('Account billing access is unavailable');
      const data = await json('https://api.browser-use.com/api/v3/billing/account', { 'X-Browser-Use-API-Key': key });
      if (!finite(data.totalCreditsBalanceUsd)) throw new Error('Unexpected Browser Use billing response');
      return missing(`USD ${data.totalCreditsBalanceUsd.toFixed(2)} remaining credit. This balance does not establish MTD spend.`);
    },
    'TinyFish': () => missing('Wallet billing is visible in the dashboard. No verified unattended monetary feed.'),
  };
}
