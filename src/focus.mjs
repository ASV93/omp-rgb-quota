import { spawn as spawnProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const helperPath = fileURLToPath(new URL('./focus.ps1', import.meta.url));
const temporaryPath = fileURLToPath(new URL('../.cache/tmp/', import.meta.url));
const defaultTimers = { setTimeout, clearTimeout, now: Date.now };

/**
 * Observa el foco real; no emite un estado supuesto antes de recibir WinAPI.
 * Ante errores emite false y reinicia tras 1–30 s de backoff; los avisos españoles
 * se limitan a uno cada 30 s. El silencio es normal: el helper solo emite cambios.
 * Cleanup cancela reintentos, espera close y descarta toda salida tardía.
 * env permite overrides; TEMP/TMP/TMPDIR usan .cache/tmp salvo override explícito.
 * platform, spawn y timers permiten probar sin consultar ni cambiar el SO.
 */
export function watchFocus(onChange, {
  onError = () => {},
  processId = process.pid,
  intervalMs = 500,
  env = {},
  platform = process.platform,
  spawn = spawnProcess,
  timers = defaultTimers,
} = {}) {
  let active;
  let stopped = false;
  let previous;
  let retry;
  let failures = 0;
  let lastWarning = -Infinity;
  let cleanupPromise;
  let childEnv;

  function report(message) {
    try {
      if (previous !== false) {
        previous = false;
        onChange(false);
      }
    } finally {
      if (!stopped && timers.now() - lastWarning >= 30_000) {
        lastWarning = timers.now();
        onError(message);
      }
    }
  }

  function scheduleRetry() {
    if (stopped || retry !== undefined) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5));
    retry = timers.setTimeout(() => {
      retry = undefined;
      if (!stopped) start();
    }, delay);
  }

  function start() {
    if (stopped) return;
    let child;
    try {
      child = spawn('powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', helperPath, '-TargetProcessId', String(processId), '-IntervalMs', String(intervalMs),
      ], {
        windowsHide: true,
        // fd 3 conserva la consola clásica para GetConsoleWindow/GetConsoleProcessList.
        stdio: ['pipe', 'pipe', 'pipe', 1],
        env: childEnv,
      });
    } catch (error) {
      try { report(`No se pudo iniciar el observador de foco de Windows: ${error.message}`); }
      finally { scheduleRetry(); }
      return;
    }
    let resolveClosed;
    const record = { child, failed: false, ended: false, closed: new Promise(resolve => { resolveClosed = resolve; }) };
    active = record;
    const started = timers.now();
    let buffer = '';
    const acceptsOutput = () => !stopped && active === record && !record.failed;

    function terminate() {
      if (!record.ended) {
        child.stdin?.end();
        child.kill();
      }
    }
    record.terminate = terminate;

    function fail(message) {
      if (!acceptsOutput()) return;
      record.failed = true;
      if (timers.now() - started >= 60_000) failures = 0;
      try { report(message); } finally { terminate(); }
    }
    function onData(chunk) {
      if (!acceptsOutput()) return;
      buffer += chunk;
      if (buffer.length > 8192) {
        fail('El observador de foco devolvió una respuesta demasiado larga.');
        return;
      }
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line !== 'true' && line !== 'false') {
          fail('El observador de foco devolvió una respuesta desconocida.');
          return;
        }
        const focused = line === 'true';
        if (focused !== previous) {
          previous = focused;
          onChange(focused);
          if (!acceptsOutput()) return;
        }
      }
    }
    function onStderr(chunk) {
      if (String(chunk).trim()) fail(`Error del observador de foco: ${String(chunk).trim()}`);
    }
    function onProcessError(error) {
      fail(`No se pudo ejecutar el observador de foco de Windows: ${error.message}`);
    }
    function onExit(code, signal) {
      record.ended = true;
      fail(`El observador de foco de Windows terminó inesperadamente (${signal ?? code ?? 'sin estado'}).`);
    }
    function onClose(code, signal) {
      try { onExit(code, signal); } finally {
        child.stdout?.removeListener('data', onData);
        child.stderr?.removeListener('data', onStderr);
        child.stdin?.removeListener('error', onProcessError);
        child.removeListener('error', onProcessError);
        child.removeListener('exit', onExit);
        child.removeListener('close', onClose);
        if (active === record) active = undefined;
        resolveClosed();
        scheduleRetry();
      }
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', onData);
    child.stderr.on('data', onStderr);
    child.stdin?.on('error', onProcessError);
    child.on('error', onProcessError);
    child.on('exit', onExit);
    child.on('close', onClose);
  }

  function cleanup() {
    if (cleanupPromise) return cleanupPromise;
    stopped = true;
    if (retry !== undefined) timers.clearTimeout(retry);
    retry = undefined;
    const record = active;
    cleanupPromise = (async () => {
      if (!record) return;
      // Un fallo ya solicitó terminar el proceso; no enviar otra señal.
      if (!record.failed) record.terminate();
      await record.closed;
    })();
    return cleanupPromise;
  }

  if (platform !== 'win32') {
    report('La detección de foco de OMP solo está disponible en Windows.');
    return cleanup;
  }
  if (!Number.isSafeInteger(processId) || processId <= 0 || processId > 0xffffffff
    || !Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 0x7fffffff) {
    report('La configuración del observador de foco de Windows no es válida.');
    return cleanup;
  }
  try {
    childEnv = { ...process.env, ...env };
    const temp = Object.entries(env).find(([key]) => key.toUpperCase() === 'TEMP')?.[1] ?? temporaryPath;
    const tmp = Object.entries(env).find(([key]) => key.toUpperCase() === 'TMP')?.[1] ?? temp;
    const tmpdir = Object.entries(env).find(([key]) => key.toUpperCase() === 'TMPDIR')?.[1] ?? temp;
    for (const key of Object.keys(childEnv)) {
      if (['TEMP', 'TMP', 'TMPDIR'].includes(key.toUpperCase())) delete childEnv[key];
    }
    mkdirSync(temp, { recursive: true });
    if (tmp !== temp) mkdirSync(tmp, { recursive: true });
    if (tmpdir !== temp && tmpdir !== tmp) mkdirSync(tmpdir, { recursive: true });
    childEnv.TEMP = temp;
    childEnv.TMP = tmp;
    childEnv.TMPDIR = tmpdir;
  } catch (error) {
    report(`No se pudo preparar el observador de foco de Windows: ${error.message}`);
    return cleanup;
  }
  start();
  return cleanup;
}
