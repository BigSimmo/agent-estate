import { setImmediate as nextTurn } from 'node:timers/promises';

const MAX_FRAME = 32768;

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

export function bridgeDial(input, output, onFailure = () => {}) {
  let used = false;
  return function dial({ version, signal } = {}) {
    if (used || version !== 1) return Promise.reject(new Error('Invalid desktop pipe dial'));
    used = true;

    return new Promise((resolve, reject) => {
      const socket = new EventTarget();
      socket.readyState = 0;
      const pipe = openPipe(input, output, signal, failed => {
        if (failed) onFailure();
        const ready = socket.readyState === 1;
        socket.readyState = 3;
        if (!ready) {
          reject(new Error('Desktop pipe closed before READY'));
          return;
        }
        if (failed) socket.dispatchEvent(new Event('error'));
        socket.dispatchEvent(new Event('close'));
      });
      socket.close = () => pipe.finish();
      socket.send = data => {
        if (socket.readyState !== 1) return;
        try {
          pipe.write(frame(data));
        } catch {
          pipe.finish(true);
        }
      };
      if (signal?.aborted) return pipe.finish();
      pipe.read(async line => {
        if (pipe.closed) return;
        if (socket.readyState === 0) {
          if (line !== 'READY') throw new Error('Desktop pipe expected READY');
          socket.readyState = 1;
          resolve(socket);
          // The caller can attach listeners before a coalesced frame or EOF.
          await nextTurn();
        } else {
          socket.dispatchEvent(new MessageEvent('message', { data: frame(line) }));
        }
      });
    });
  };
}

export function runRelay(input, output, dial, signal) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    let socket;
    const pipe = openPipe(input, output, signal, failed => {
      controller.abort();
      try { socket?.close(); } catch { /* Transport is already unusable. */ }
      if (failed) reject(new Error('Relay session failed'));
      else resolve();
    });
    if (signal?.aborted) return pipe.finish();
    pipe.read(line => {
      if (pipe.closed) return;
      if (socket?.readyState !== 1 || socket.bufferedAmount > 0) throw new Error('Relay socket cannot send');
      socket.send(frame(line));
    });

    void Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return dial({ version: 1, signal: controller.signal });
    }).then(connected => {
      if (pipe.closed) return connected.close();
      socket = connected;
      if (socket.readyState !== 1) return pipe.finish(true);
      socket.addEventListener('close', () => pipe.finish(), { once: true });
      socket.addEventListener('error', () => pipe.finish(true), { once: true });
      socket.addEventListener('message', event => {
        if (pipe.closed) return;
        try {
          pipe.write(frame(event.data));
        } catch {
          pipe.finish(true);
        }
      });
      pipe.write('READY');
    }).catch(() => pipe.finish(true));
  });
}
