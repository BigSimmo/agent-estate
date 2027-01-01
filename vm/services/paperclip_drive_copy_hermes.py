# Puts one backup in josh's Google Drive through the Composio connection Hermes Cloud already holds. Sent over SSH to
# Hermes's own Python and run in memory; the request is appended as a main("...") call. It only looks and uploads:
# nothing in Drive is changed or removed. It prints one JSON line of fixed codes, never the link, a key or error text.
import json
import os
import subprocess
import time

HOME = '/opt/data'
COMPOSIO = HOME + '/.composio/composio'
ACCOUNT = 'googledrive_varda-flag'
# josh's existing Drive folders, both under "Estate Backups": "paperclip-daily" and "Hermes".
FOLDERS = {'paperclip': '1Xf_aSrSOS-QY5TmUm7BQPm9JJen3AudT', 'hermes': '1Yq6hgldnl4KyOYUUFeL-aBOC_tYDIRDS'}
LOOKS, WAIT = 12, 10


class Failure(Exception):
    pass


# ---- The one part to swap if Hermes Cloud reaches Composio another way: composio(tool, arguments, timeout) -> data.
# It uses Hermes's own Composio program and sign-in. The arguments, which can hold the link, travel on stdin.

def composio(tool, arguments, timeout=60):
    # As root, run it as Hermes's own user so it never leaves root-owned files behind.
    owner = os.stat(HOME)
    user = {'user': owner.st_uid, 'group': owner.st_gid, 'extra_groups': []} if os.geteuid() == 0 else {}
    try:
        done = subprocess.run(
            [COMPOSIO, 'execute', tool, '--account', ACCOUNT, '--data', '-', '--log-level', 'None'],
            input=json.dumps(arguments).encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout,
            cwd='/', env={**os.environ, 'HOME': HOME}, **user)
        answer = json.loads(done.stdout)
        if answer['successful'] is not True or answer.get('error'):
            raise ValueError
        return answer['data']
    except FileNotFoundError:
        raise Failure('composio_not_configured') from None
    except Exception:
        raise Failure('composio_failed') from None


# ---- End of the swappable part.

def look(folder, name, size, md5):
    """None when the name is free, True when the same file is there. Anything unclear stops the copy."""
    data = composio('GOOGLEDRIVE_LIST_FILES', {
        'q': "name = '%s' and '%s' in parents and trashed = false" % (name, folder), 'corpora': 'user', 'pageSize': 100,
        'fields': 'nextPageToken,incompleteSearch,files(id,name,size,md5Checksum,parents)'})
    files = data.get('files') if isinstance(data, dict) else None
    # A page token means the filter was not applied, so "not found" could be wrong.
    if not isinstance(files, list) or data.get('nextPageToken') or data.get('incompleteSearch'):
        raise Failure('lookup_failed')
    for file in files:
        if file.get('name') != name or folder not in (file.get('parents') or []):
            raise Failure('lookup_failed')
        if not file.get('md5Checksum') or not file.get('size'):
            raise Failure('lookup_failed')
        if file['md5Checksum'] != md5 or int(file['size']) != size:
            raise Failure('conflict')
    return True if files else None


def copy(set, name, size, md5, link=None):
    folder = FOLDERS[set]
    done = {'ok': True, 'md5': md5, 'size': size}
    if look(folder, name, size, md5):
        return {**done, 'result': 'present'}
    if not link:
        return {'ok': True, 'result': 'absent'}
    try:
        composio('GOOGLEDRIVE_UPLOAD_FROM_URL', {'name': name, 'source_url': link, 'parent_folder_id': folder,
                                                 'mime_type': 'application/octet-stream'}, 540)
    except Failure:
        pass  # A slow upload can still land, so only what Drive shows decides. It is never sent twice.
    problem = 'upload_failed'
    for attempt in range(LOOKS):
        if attempt:
            time.sleep(WAIT)
        try:
            if look(folder, name, size, md5):
                return {**done, 'result': 'uploaded'}
        except Failure as failure:
            if str(failure) == 'conflict':
                raise Failure('mismatch') from None
            problem = str(failure)
    raise Failure(problem)


def main(request):
    try:
        answer = copy(**json.loads(request))
    except Failure as failure:
        answer = {'ok': False, 'code': str(failure)}
    except Exception:
        answer = {'ok': False, 'code': 'unexpected'}
    print(json.dumps(answer))
