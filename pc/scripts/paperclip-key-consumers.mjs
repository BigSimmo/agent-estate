import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseEnv } from 'node:util';

const sourceTypes = {
  'edge-hub': ['worker', 'names'],
  gateway: ['worker', 'names'],
  'pc-env': ['process-env', 'env', 'names'],
  'pc-agent': ['json-env', 'env', 'names'],
  'vm-env': ['env', 'names'],
};
const envName = /^[A-Z_][A-Z0-9_]*$/;
const paperclipBinding = /^PAPERCLIP_(?:(?:[A-Z0-9]+_)*(?:KEY|TOKEN)(?:_[A-Z0-9_]+)?)$/;
const nonCredentialSuffix = /_(?:FILE|EXPIRES_AT|DISABLED|RE)$/;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readEnvNames(file) {
  return Object.keys(parseEnv(readFileSync(file, 'utf8')));
}

function readNames(source, root) {
  if (source.type === 'process-env') return Object.keys(process.env).map(name =>
    process.platform === 'win32' ? name.toUpperCase() : name);

  const file = resolve(root, source.file);
  if (source.type === 'env') return readEnvNames(file);

  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (source.type === 'json-env') {
    // A path of object properties selects the agent's actual environment map.
    if (!Array.isArray(source.path)) throw new Error();
    const env = source.path.reduce((node, key) =>
      typeof key === 'string' && isObject(node) && Object.hasOwn(node, key) ? node[key] : undefined, data);
    if (!isObject(env)) throw new Error();
    return Object.keys(env);
  }

  if (!Array.isArray(data)) throw new Error();
  const names = source.type === 'worker' ? data.map(item => item?.name) : data;
  if (names.some(name => typeof name !== 'string' || !envName.test(name))) throw new Error();
  return names;
}

function isCredentialBinding(name) {
  return typeof name === 'string' && paperclipBinding.test(name) &&
    !nonCredentialSuffix.test(name) && name !== 'PAPERCLIP_NOTIFY_TELEGRAM_TOKEN';
}

function isKeyReference(reference) {
  return isObject(reference) && ['id', 'name'].every(field =>
    Object.hasOwn(reference, field) && typeof reference[field] === 'string' && reference[field].trim());
}

function checkConsumers(selector, manifestFile) {
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  if (!isObject(manifest) || Object.keys(manifest).some(name => !Object.hasOwn(sourceTypes, name))) {
    throw new Error();
  }

  let found = false;
  let incomplete = false;
  for (const [category, types] of Object.entries(sourceTypes)) {
    const sources = manifest[category];
    if (!Array.isArray(sources) || sources.length === 0) {
      console.error(`${category}: missing inventory`);
      incomplete = true;
      continue;
    }

    for (const [index, source] of sources.entries()) {
      const label = `${category}[${index + 1}]`;
      try {
        if (!isObject(source) || !types.includes(source.type) || !isObject(source.keys)) throw new Error();
        const names = new Set(readNames(source, dirname(resolve(manifestFile))));
        // Mapped aliases are also credential bindings, even without a PAPERCLIP_ prefix.
        const aliases = Object.keys(source.keys);
        if (aliases.some(name => !envName.test(name))) throw new Error();
        for (const name of [...new Set([...names].filter(isCredentialBinding).concat(aliases))].sort()) {
          const reference = Object.hasOwn(source.keys, name) ? source.keys[name] : undefined;
          if (!names.has(name) || !isKeyReference(reference)) {
            console.error(`${label} ${name}: unverified binding`);
            incomplete = true;
          } else if (reference.id === selector || reference.name === selector) {
            console.log(`${label} ${name}`);
            found = true;
          }
        }
      } catch {
        console.error(`${label}: invalid or unreadable inventory`);
        incomplete = true;
      }
    }
  }
  return found ? 1 : incomplete ? 2 : 0;
}

const args = process.argv.slice(2);
try {
  if (args[0] === '--env-names' && args.length === 2) {
    console.log(JSON.stringify(readEnvNames(args[1]).filter(name => envName.test(name)).sort()));
  } else if (args.length === 2 && args[0].trim() && !args[0].startsWith('--')) {
    process.exitCode = checkConsumers(args[0], args[1]);
  } else {
    console.error('Usage: node paperclip-key-consumers.mjs <key-id-or-name> <inventory.json>');
    console.error('       node paperclip-key-consumers.mjs --env-names <env-file>');
    process.exitCode = 2;
  }
} catch {
  // Parser and filesystem errors may contain values, file paths or command arguments.
  console.error('Invalid or unreadable input.');
  process.exitCode = 2;
}
