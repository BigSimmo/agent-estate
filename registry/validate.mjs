import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const schema = JSON.parse(readFileSync(new URL('item.schema.json', import.meta.url), 'utf8'));
const examples = fileURLToPath(new URL('examples/', import.meta.url));

export function isCalendarDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validateItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('expected one JSON object');
  }
  for (const key of schema.required) {
    if (!Object.hasOwn(item, key)) throw new Error(key + ' is required');
  }
  for (const [key, value] of Object.entries(item)) {
    if (!Object.hasOwn(schema.properties, key)) throw new Error('unexpected property');
    const { type, pattern, format } = schema.properties[key];
    if (typeof value !== type) throw new Error(key + ' must be a ' + type);
    if (pattern && !new RegExp(pattern, 'u').test(value)) {
      throw new Error(key + ' has an invalid format');
    }
    if (format === 'date' && !isCalendarDate(value)) {
      throw new Error(key + ' must be a calendar date');
    }
  }
}

export function readRegistry(directory = examples) {
  const files = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map(({ name }) => name)
    .sort();
  if (!files.length) throw new Error('registry directory has no JSON items');

  const seen = new Set();
  return files.map((file) => {
    let item;
    try {
      item = JSON.parse(readFileSync(join(directory, file), 'utf8'));
    } catch {
      throw new Error(file + ': cannot read a valid JSON item');
    }
    try {
      validateItem(item);
      if (seen.has(item.id)) throw new Error('duplicate id');
      seen.add(item.id);
    } catch (error) {
      throw new Error(file + ': ' + error.message);
    }
    return item;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const items = readRegistry(process.argv[2]);
    console.log('Validated ' + items.length + ' registry items');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
