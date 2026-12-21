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

if (import.meta.main) {
  try {
    const query = type => execFileSync('C:\\Windows\\System32\\whoami.exe', ['/' + type, '/fo', 'csv', '/nh'], {
      windowsHide:true, timeout:10000, encoding:'utf8', env:{SystemRoot:'C:\\Windows'},
    });
    const user = query('user').match(/"(S-1-5-\d+)"/)?.[1];
    const groups = query('groups').match(/S-1-5-87(?:-\d+){5}\b/g) ?? [];
    prove(process.argv[2], process.argv[3], user, groups, (file,flags) => closeSync(openSync(file,flags)));
  } catch (e) {
    process.exitCode = e.message === 'Wrong identity' ? 41 : e.message === 'Wrong access' ? 42 : e.code === 'ENOENT' ? 44 : 43;
  }
}
