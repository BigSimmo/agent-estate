# Puts one backup in josh's Google Drive through the Composio connection Hermes Cloud already holds. Sent over SSH to
# Hermes's own Python and run in memory; the request is appended as a main("...") call. It only looks and uploads:
# nothing in Drive is changed or removed. It prints one JSON line of fixed codes, never the link, a key or error text.
import json
import os
import re
import time
import urllib.request

HOME = '/opt/data'
COMPOSIO = 'https://connect.composio.dev/'
FOLDER = '1Xf_aSrSOS-QY5TmUm7BQPm9JJen3AudT'  # "paperclip-daily"
LOOKS, WAIT = 12, 10


class Failure(Exception):
    pass


# ---- The one part to swap if Hermes Cloud reaches Composio another way: composio(slug, arguments, timeout) -> data.
# Assumes config.yaml has an mcp_servers entry for connect.composio.dev whose headers hold the key, or a ${NAME} from
# the environment or HOME/.env. Any other setup stops with composio_not_configured.

def settings():
    import yaml
    values = {}
    try:
        with open(HOME + '/.env', encoding='utf-8') as file:
            for line in file:
                name, found, value = line.strip().removeprefix('export ').partition('=')
                if found and not name.startswith('#'):
                    values[name.strip()] = value.strip().strip('\'"')
    except OSError:
        pass
    values.update(os.environ)
    try:
        with open(HOME + '/config.yaml', encoding='utf-8') as file:
            servers = yaml.safe_load(file)['mcp_servers'].values()
        for server in servers:
            if str(server.get('url', '')).startswith(COMPOSIO) and server.get('headers'):
                fill = lambda text: re.sub(r'\$\{(\w+)\}', lambda m: values[m.group(1)], str(text))
                return server['url'], {name: fill(text) for name, text in server['headers'].items()}
    except Exception:
        pass
    raise Failure('composio_not_configured')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def rpc(url, headers, body, timeout):
    request = urllib.request.Request(url, json.dumps({'jsonrpc': '2.0', **body}).encode(), {
        **headers, 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream',
        'User-Agent': 'drive-copy/1.0'})
    with urllib.request.build_opener(NoRedirect).open(request, timeout=timeout) as response:
        session = response.headers.get('mcp-session-id')
        if 'id' not in body:
            return None, session
        if 'text/event-stream' not in response.headers.get('Content-Type', ''):
            return json.load(response), session
        for line in response:
            if line.startswith(b'data:'):
                message = json.loads(line[5:].strip() or b'{}')
                if message.get('id') == body['id']:
                    return message, session
    raise ValueError


def composio(slug, arguments, timeout=60):
    url, headers = settings()
    try:
        _, session = rpc(url, headers, {'id': 1, 'method': 'initialize', 'params': {
            'protocolVersion': '2025-03-26', 'capabilities': {}, 'clientInfo': {'name': 'drive-copy', 'version': '1'}}}, 60)
        if session:
            headers['mcp-session-id'] = session
        rpc(url, headers, {'method': 'notifications/initialized'}, 60)
        message, _ = rpc(url, headers, {'id': 2, 'method': 'tools/call', 'params': {
            'name': 'COMPOSIO_MULTI_EXECUTE_TOOL', 'arguments': {
                'tools': [{'tool_slug': slug, 'arguments': arguments}], 'sync_response_to_workbench': False}}}, timeout)
        if message['result'].get('isError'):
            raise ValueError
        answer = json.loads(message['result']['content'][0]['text'])
        result = answer['data']['results'][0]
        if result.get('error') or result['response'].get('successful') is False:
            raise ValueError
        return result['response']['data']
    except Exception:
        raise Failure('composio_failed') from None


# ---- End of the swappable part.

def look(name, size, md5):
    """None when the name is free, True when the same file is there. Anything unclear stops the copy."""
    data = composio('GOOGLEDRIVE_FIND_FILE', {
        'q': "name = '%s' and '%s' in parents and trashed = false" % (name, FOLDER), 'corpora': 'user', 'pageSize': 100,
        'fields': 'nextPageToken,incompleteSearch,files(id,name,size,md5Checksum,parents)'})
    files = data.get('files') if isinstance(data, dict) else None
    # A page token means the filter was not applied, so "not found" could be wrong.
    if not isinstance(files, list) or data.get('nextPageToken') or data.get('incompleteSearch'):
        raise Failure('lookup_failed')
    for file in files:
        if file.get('name') != name or FOLDER not in (file.get('parents') or []):
            raise Failure('lookup_failed')
        if not file.get('md5Checksum') or not file.get('size'):
            raise Failure('lookup_failed')
        if file['md5Checksum'] != md5 or int(file['size']) != size:
            raise Failure('conflict')
    return True if files else None


def copy(name, size, md5, link=None):
    done = {'ok': True, 'md5': md5, 'size': size}
    if look(name, size, md5):
        return {**done, 'result': 'present'}
    if not link:
        return {'ok': True, 'result': 'absent'}
    try:
        composio('GOOGLEDRIVE_UPLOAD_FROM_URL', {'name': name, 'source_url': link, 'parent_folder_id': FOLDER,
                                                 'mime_type': 'application/octet-stream'}, 540)
    except Failure:
        pass  # A slow upload can still land, so only what Drive shows decides. It is never sent twice.
    problem = 'upload_failed'
    for attempt in range(LOOKS):
        if attempt:
            time.sleep(WAIT)
        try:
            if look(name, size, md5):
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
