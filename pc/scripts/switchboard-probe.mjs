import { closeSync, constants, openSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export function prove(index, list, user, groups, open) {
  const ids = list.split(',');
  if (!/^[012]$/.test(index) || ids.length !== 3 || new Set(ids).size !== 3 ||
      ids.some(s => !/^S-1-5-87(?:-\d+){5}$/.test(s)) ||
      user !== 'S-1-5-19' || groups.length !== 1 || groups[0] !== ids[index]) {
    throw new Error('Wrong identity');
  }
  for (const i of [0,1,2]) {
    const file = join(import.meta.dirname, 'reader-' + i + '.marker');
    for (const access of ['r', constants.O_WRONLY]) {
      let readable = false;
      try { open(file, access); readable = true; }
      catch (error) { if (!['EACCES','EPERM'].includes(error.code)) throw error; }
      if (readable !== (String(i) === index && access === 'r')) throw new Error('Wrong access');
    }
  }
  return true;
}

export function identity(csv) {
  const user = csv.match(/^"[^"\r\n]+","(S-1-5-\d+)"(?:\r?\n|$)/)?.[1];
  const groups = csv.match(/S-1-5-87(?:-\d+){5}\b/g) ?? [];
  return [user, groups];
}

if (import.meta.main) {
  try {
    const csv = execFileSync('C:\\Windows\\System32\\whoami.exe', ['/all', '/fo', 'csv', '/nh'], {
      windowsHide:true, timeout:35000, encoding:'utf8', env:{SystemRoot:'C:\\Windows'},
    });
    prove(process.argv[2], process.argv[3], ...identity(csv), (file,flags) => closeSync(openSync(file,flags)));
  } catch (e) {
    process.exitCode = e.message === 'Wrong identity' ? 41 : e.message === 'Wrong access' ? 42 :
      e.code === 'ENOENT' ? 44 : e.code === 'ETIMEDOUT' ? 45 : 43;
  }
}
