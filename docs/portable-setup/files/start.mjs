// Synthetic stand-in for a service: it starts only if its own files are present.
import { readFileSync } from 'node:fs';

const settings = JSON.parse(readFileSync(new URL('./settings.json', import.meta.url), 'utf8'));
if (!settings.name || !process.env.EXAMPLE_PROFILE) throw new Error('setup is incomplete');
console.log(`READY ${settings.name} (${process.env.EXAMPLE_PROFILE})`);
