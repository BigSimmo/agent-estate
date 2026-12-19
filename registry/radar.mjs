import { isCalendarDate, readRegistry } from './validate.mjs';

const millisecondsPerDay = 86_400_000;

try {
  const [, , directory, asOf = new Intl.DateTimeFormat('sv-SE', {
    dateStyle: 'short',
    timeZone: 'Australia/Perth',
  }).format(new Date())] = process.argv;
  if (!isCalendarDate(asOf)) throw new Error('as-of date must be YYYY-MM-DD');

  const items = readRegistry(directory)
    .filter(({ retired }) => !retired)
    .map(({ id, owner, expiresOn }) => ({
      id,
      owner,
      expiresOn,
      daysUntilExpiry: (Date.parse(expiresOn) - Date.parse(asOf)) / millisecondsPerDay,
    }))
    .sort((left, right) => left.daysUntilExpiry - right.daysUntilExpiry || left.id.localeCompare(right.id));

  console.log(JSON.stringify({
    asOf,
    expired: items.filter(({ daysUntilExpiry }) => daysUntilExpiry < 0),
    within14Days: items.filter(({ daysUntilExpiry }) => daysUntilExpiry >= 0 && daysUntilExpiry <= 14),
    within30Days: items.filter(({ daysUntilExpiry }) => daysUntilExpiry >= 0 && daysUntilExpiry <= 30),
  }, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
