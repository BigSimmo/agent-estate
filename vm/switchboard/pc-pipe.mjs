import { setImmediate as nextTurn } from 'node:timers/promises';

const MAX_FRAME = 32768;
const DIAL_TIMEOUT_MS = 15_000;

function frame(line) {
  if (typeof line !== 'string' || line.length > MAX_FRAME || line.includes('\n')) {
    throw new Error('Invalid pipe frame');
  }
  const value = JSON.parse(line);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid pipe frame');
  }
  return line;
}

async function readLines(input, receive) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let partial = '';
  for await (const chunk of input) {
    const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let start = 0;
    let newline;
    while ((newline = text.indexOf('\n', start)) !== -1) {
      if (partial.length + newline - start > MAX_FRAME) throw new Error('Oversize pipe frame');
      await receive(partial + text.slice(start, newline));
      partial = '';
      start = newline + 1;
    }
    if (partial.length + text.length - start > MAX_FRAME) throw new Error('Oversize pipe frame');
    partial += text.slice(start);
  }
  if (partial || decoder.decode()) throw new Error('Truncated pipe frame');
}

function openPipe(input, output, signal, onFinish) {
  let closed = false;
  const abort = () => finish();
  const error = () => finish(true);
  function finish(failed = false) {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', abort);
    input.destroy();
    if (!output.destroyed) {
      if (failed) output.destroy();
      else output.end();
    }
    onFinish(failed);
  }
  input.once('error', error);
  input.once('close', () => { if (!input.readableEnded) abort(); });
  output.once('error', error);
  output.once('close', abort);
  output.once('finish', abort);
  signal?.addEventListener('abort', abort, { once: true });
  return {
    get closed() { return closed; },
    finish,
    read(receive) { void readLines(input, receive).then(abort, error); },
    write(line) {
      if (closed) return;
      try {
        if (!output.write(`${line}\n`)) error();
      } catch {
        error();
      }
    },
  };
}

// Jittered delays of 1 s doubling to 30 s. Only a line that stayed up for 30 s resets them,
// so two hosts replacing each other cannot redial in a tight loop.
export function createBackoff({ random = Math.random, now = () => performance.now() } = {}) {
  let next = 1000;
  let upAt = null;
  return {
    up() { upAt = now(); },
    delay() {
      if (upAt !== null && now() - upAt >= 30_000) next = 1000;
      upAt = null;
      const base = next;
      next = Math.min(30_000, next * 2);
      return base / 2 + random() * base / 2;
    },
  };
}

// The pipe outlives a line. The relay sends READY, READY <n> or DOWN <n>. The desktop sends
// DROP to close the line and DIAL <n> to ask for the next one. Only the current <n> counts,
// so nothing queued for an earlier line can reach a later one.
export function bridgeDial(input, output, onFailure = () => {}, onEnd = () => {}) {
  let pipe;
  let current;
  let generation = 0;

  function onFinish(failed) {
    if (failed) onFailure();
    current?.lost(failed);
    onEnd();
  }

  async function receive(line) {
    if (pipe.closed) return;
    const [, word, number] = /^(READY|DOWN)(?: ([1-9][0-9]{0,8}))?$/.exec(line) ?? [];
    if (generation === 1 && current?.readyState === 0 && line !== 'READY') {
      throw new Error('Desktop pipe expected READY');
    }
    if (!word) {
      const data = frame(line);
      if (current?.readyState === 1) current.dispatchEvent(new MessageEvent('message', { data }));
      return;
    }
    if (!current || Number(number ?? 1) !== generation) return;
    if (word === 'DOWN') return current.lost();
    if (current.readyState !== 0) throw new Error('Unexpected READY');
    current.ready();
    // The caller can attach listeners before a coalesced frame or EOF.
    await nextTurn();
  }

  return function dial({ version, signal } = {}) {
    if (current || pipe?.closed || version !== 1) return Promise.reject(new Error('Invalid desktop pipe dial'));
    if (signal?.aborted) return Promise.reject(new Error('Desktop pipe dial aborted'));

    return new Promise((resolve, reject) => {
      const socket = new EventTarget();
      socket.readyState = 0;
      current = socket;
      function detach() {
        signal?.removeEventListener('abort', abandon);
        socket.readyState = 3;
        if (current === socket) current = undefined;
      }
      function abandon() {
        detach();
        // The relay may still be dialling. Its late line must not stay up unused.
        pipe.write('DROP');
        reject(new Error('Desktop pipe dial aborted'));
      }
      signal?.addEventListener('abort', abandon, { once: true });
      socket.ready = () => {
        signal?.removeEventListener('abort', abandon);
        socket.readyState = 1;
        resolve(socket);
      };
      socket.lost = failed => {
        const ready = socket.readyState === 1;
        detach();
        if (!ready) return reject(new Error('Desktop pipe closed before READY'));
        if (failed) socket.dispatchEvent(new Event('error'));
        socket.dispatchEvent(new Event('close'));
      };
      socket.close = () => pipe.finish();
      // Ends this line only. The next dial asks the relay for a new one.
      socket.drop = () => {
        if (current !== socket) return;
        detach();
        pipe.write('DROP');
      };
      socket.send = data => {
        if (socket.readyState !== 1) return;
        try {
          pipe.write(frame(data));
        } catch {
          pipe.finish(true);
        }
      };
      generation++;
      if (pipe) return pipe.write(`DIAL ${generation}`);
      pipe = openPipe(input, output, undefined, onFinish);
      pipe.read(receive);
    });
  };
}

export function runRelay(input, output, dial, signal) {
  return new Promise((resolve, reject) => {
    const backoff = createBackoff();
    let socket, attempt, retry, refused;
    let generation = 1;
    // The relay retries alone until its first READY. After that the desktop asks for each dial.
    let driven = false;
    const pipe = openPipe(input, output, signal, failed => {
      release();
      if (refused) reject(Object.assign(new Error(`Relay session refused: ${refused}`), { refused }));
      else if (failed) reject(new Error('Relay session failed'));
      else resolve();
    });
    if (signal?.aborted) return pipe.finish();

    function release() {
      clearTimeout(retry);
      attempt?.abort();
      const old = socket;
      socket = undefined;
      try { old?.close(); } catch { /* Transport is already unusable. */ }
    }
    function down() {
      release();
      if (pipe.closed) return;
      if (driven) pipe.write(`DOWN ${generation}`);
      else retry = setTimeout(connect, backoff.delay());
    }
    async function connect() {
      const mine = attempt = new AbortController();
      const timeout = setTimeout(down, DIAL_TIMEOUT_MS);
      mine.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
      let connected;
      try {
        connected = await dial({ version: 1, signal: mine.signal });
      } catch (error) {
        if (mine.signal.aborted) return;
        refused = error?.refused;
        // An unclassified failure before any line is a fault here, not a lost connection.
        if (refused || (!driven && !error?.transient)) pipe.finish(true);
        else down();
        return;
      }
      clearTimeout(timeout);
      if (mine.signal.aborted) return connected.close();
      socket = connected;
      if (socket.readyState !== 1) return down();
      const lost = () => { if (socket === connected) down(); };
      connected.addEventListener('close', lost, { once: true });
      connected.addEventListener('error', lost, { once: true });
      connected.addEventListener('message', event => {
        if (pipe.closed || socket !== connected) return;
        try {
          pipe.write(frame(event.data));
        } catch {
          pipe.finish(true);
        }
      });
      driven = true;
      pipe.write(generation === 1 ? 'READY' : `READY ${generation}`);
    }

    pipe.read(line => {
      if (pipe.closed) return;
      if (line === 'DROP') return release();
      const next = /^DIAL ([1-9][0-9]{0,8})$/.exec(line);
      if (next) {
        if (Number(next[1]) <= generation) throw new Error('Stale dial request');
        generation = Number(next[1]);
        driven = true;
        release();
        void connect();
        return;
      }
      const data = frame(line);
      // The desktop has not yet seen DOWN. Its run is fenced and this report is dropped.
      if (!socket) return;
      if (socket.readyState !== 1 || socket.bufferedAmount > 0) return down();
      socket.send(data);
    });
    void Promise.resolve().then(() => { if (!pipe.closed) return connect(); });
  });
}
