import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaults, validateConfig, loadConfig } from '../src/config.mjs';
import { acquireLock, QuotaController } from '../src/controller.mjs';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Controller did not recover')), 1500); })]); }
  finally { clearTimeout(timer); }
}
function setup(options = {}) {
  const events = [];
  const warnings = [];
  let focus;
  let focusError;
  let locked = false;
  const provider = {
    show: async colors => { events.push(['show', colors]); return ['keyboard']; },
    restore: async () => { events.push(['restore']); },
    close: async () => { events.push(['close']); },
  };
  const controller = new QuotaController({
    config: { ...defaults, focusOnly: true },
    providerFactory: () => provider,
    readQuota: async () => ({ remainingPercent: 45, fetchedAt: Date.now() }),
    notify: message => warnings.push(message),
    focusWatch: (callback, { onError }) => { focus = callback; focusError = onError; callback(true); return async () => {}; },
    lock: async () => { locked = true; return async () => { locked = false; events.push(['release']); }; },
    retryDelayMs: 5,
    ...options,
  });
  return { controller, events, warnings, provider, focus: value => focus(value), failFocus: message => { focus(false); focusError(message); }, locked: () => locked };
}
const showCount = events => events.filter(([name]) => name === 'show').length;

// A real TCP reservation also protects against independent OMP processes.
async function freePort() {
  const { createServer } = await import('node:net');
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('45 % en arranque; off restaura y libera; on vuelve a consultar', async () => {
  const { controller, events, locked } = setup();
  try {
    await controller.start();
    await controller.refresh();
    const colors = events.find(([name]) => name === 'show')[1];
    assert.deepEqual(colors.slice(0, 5), Array(5).fill({ red: 255, green: 0, blue: 0 }));
    assert.deepEqual(colors.slice(5), Array(7).fill({ red: 0, green: 0, blue: 0 }));
    assert.match(controller.status, /45%/);
    await controller.stop();
    assert.equal(locked(), false);
    assert.ok(events.some(([name]) => name === 'restore'));
    await controller.start();
    await controller.refresh();
    assert.equal(showCount(events), 2);
  } finally { await controller.stop(); }
});

test('un error de cuota restaura, libera la reserva y no repite avisos iguales', async () => {
  const { controller, events, warnings, locked } = setup({ readQuota: async () => { throw new Error('Cuota caducada'); } });
  try {
    await controller.start();
    await controller.refresh();
    await controller.refresh();
    assert.ok(events.some(([name]) => name === 'restore'));
    assert.equal(showCount(events), 0);
    assert.equal(locked(), false);
    assert.deepEqual(warnings, ['Cuota caducada']);
  } finally { await controller.stop(); }
});

test('off aborta una lectura en curso e impide escrituras tardías', async () => {
  const entered = deferred();
  const { controller, events, locked } = setup({ readQuota: ({ signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ remainingPercent: 100 }), { once: true });
    entered.resolve();
  }) });
  await controller.start();
  await entered.promise;
  await controller.stop();
  assert.equal(showCount(events), 0);
  assert.equal(controller.enabled, false);
  assert.equal(locked(), false);
});

test('sin teclados seleccionados avisa y libera la reserva', async () => {
  const { controller, provider, warnings, locked } = setup();
  provider.show = async () => [];
  try {
    await controller.start();
    await controller.refresh();
    assert.match(controller.status, /ningún teclado/);
    assert.equal(warnings.length, 1);
    assert.equal(locked(), false);
  } finally { await controller.stop(); }
});

test('refresh concurrente no consulta ni escribe dos veces', async () => {
  const entered = deferred();
  const result = deferred();
  let calls = 0;
  const { controller, events } = setup({ readQuota: () => { calls++; entered.resolve(); return result.promise; } });
  try {
    await controller.start();
    await entered.promise;
    const first = controller.refresh();
    const second = controller.refresh();
    assert.equal(first, second);
    result.resolve({ remainingPercent: 100, fetchedAt: Date.now() });
    await first;
    assert.equal(calls, 1);
    assert.equal(showCount(events), 1);
  } finally { await controller.stop(); }
});

test('sin foco no reserva ni consulta; al salir devuelve iluminación y propiedad', async () => {
  let focus;
  let locks = 0;
  let reads = 0;
  const { controller, events } = setup({
    focusWatch: callback => { focus = callback; callback(false); return async () => {}; },
    readQuota: async () => { reads++; return { remainingPercent: 45, fetchedAt: Date.now() }; },
    lock: async () => { locks++; return async () => { locks--; }; },
  });
  try {
    await controller.start();
    await controller.refresh();
    assert.equal(reads, 0);
    assert.equal(locks, 0);
    focus(true);
    await controller.refresh();
    assert.equal(showCount(events), 1);
    assert.equal(locks, 1);
    focus(false);
    await controller.lightQueue;
    assert.equal(locks, 0);
    assert.ok(events.some(([name]) => name === 'restore'));
    assert.match(controller.status, /pausa/);
    focus(true);
    await controller.lightQueue;
    assert.equal(showCount(events), 2);
  } finally { await controller.stop(); }
});

test('perder foco durante una escritura libera la capa al terminar sin reaplicarla', async () => {
  const entered = deferred();
  const finish = deferred();
  const { controller, provider, events, focus, locked } = setup();
  provider.show = async () => { entered.resolve(); await finish.promise; events.push(['show']); return ['keyboard']; };
  await controller.start();
  await entered.promise;
  focus(false);
  finish.resolve();
  await controller.refresh();
  await controller.lightQueue;
  assert.equal(locked(), false);
  assert.ok(events.findIndex(([name]) => name === 'restore') > events.findIndex(([name]) => name === 'show'));
  await controller.stop();
});

test('perder foco cancela la espera SDK antes de que pueda aplicar colores', async () => {
  const entered = deferred();
  let rejectShow;
  const { controller, provider, events, warnings, focus, locked } = setup();
  provider.show = () => new Promise((_, reject) => { rejectShow = reject; entered.resolve(); });
  provider.cancelPending = () => rejectShow?.(new Error('Espera cancelada'));
  await controller.start();
  await entered.promise;
  focus(false);
  await controller.refresh();
  await controller.lightQueue;
  assert.equal(showCount(events), 0);
  assert.equal(locked(), false);
  assert.deepEqual(warnings, []);
  await controller.stop();
});

test('recuperar foco tras larga ausencia refresca cuota caducada antes de escribir', async () => {
  const entered = deferred();
  const finish = deferred();
  let reads = 0;
  const { controller, events, focus, locked } = setup({ readQuota: async () => {
    reads++;
    if (reads > 1) { entered.resolve(); await finish.promise; }
    return { remainingPercent: 45, fetchedAt: Date.now() };
  } });
  try {
    await controller.start();
    await controller.refresh();
    focus(false);
    await controller.lightQueue;
    assert.equal(locked(), false);
    controller.quota.fetchedAt = Date.now() - 24 * 60 * 60 * 1000;
    focus(true);
    await entered.promise;
    assert.equal(showCount(events), 1);
    finish.resolve();
    await controller.refresh();
    assert.equal(reads, 2);
    assert.equal(showCount(events), 2);
  } finally { await controller.stop(); }
});

test('otra sesión espera sin desactivarse y toma el bloqueo real al quedar libre', async () => {
  const port = await freePort();
  const nextShow = deferred();
  const first = setup({ config: { ...defaults, focusOnly: true, lockPort: port }, lock: acquireLock });
  const second = setup({ config: { ...defaults, focusOnly: true, lockPort: port }, lock: acquireLock });
  second.provider.show = async colors => { second.events.push(['show', colors]); nextShow.resolve(); return ['keyboard']; };
  try {
    await first.controller.start();
    await first.controller.refresh();
    await second.controller.start();
    await second.controller.refresh();
    assert.equal(second.controller.enabled, true);
    assert.equal(showCount(second.events), 0);
    assert.match(second.controller.status, /otra sesión/);
    assert.deepEqual(second.warnings, []);
    first.focus(false);
    await first.controller.lightQueue;
    await bounded(nextShow.promise);
    assert.equal(showCount(second.events), 1);
  } finally { await first.controller.stop(); await second.controller.stop(); }
});

test('un fallo del observador libera al propietario; su recuperación vuelve a funcionar', async () => {
  const { controller, failFocus, focus, locked, events, warnings } = setup();
  try {
    await controller.start();
    await controller.refresh();
    failFocus('Observador reiniciándose');
    await controller.lightQueue;
    assert.equal(locked(), false);
    focus(true);
    await controller.lightQueue;
    assert.equal(locked(), true);
    assert.equal(showCount(events), 2);
    assert.deepEqual(warnings, ['Observador reiniciándose']);
  } finally { await controller.stop(); }
});

test('restauración fallida no deja un bloqueo permanente al cerrar', async () => {
  const { controller, provider, warnings, locked } = setup();
  await controller.start();
  await controller.refresh();
  provider.restore = async () => { throw new Error('SDK unavailable'); };
  await controller.stop();
  assert.equal(locked(), false);
  assert.ok(warnings.includes('SDK unavailable'));
});

test('el bloqueo real evita dos propietarios y se libera al cerrar', async () => {
  const port = await freePort();
  const release = await acquireLock(port);
  try { await assert.rejects(acquireLock(port), { code: 'EADDRINUSE' }); }
  finally { await release(); }
  await (await acquireLock(port))();
});

test('focusOnly false mantiene luces sin crear un observador de foco', async () => {
  const { controller, events } = setup({
    config: { ...defaults, focusOnly: false },
    focusWatch: () => { throw new Error('Focus watcher must not start'); },
  });
  try {
    await controller.start();
    await controller.refresh();
    assert.equal(showCount(events), 1);
  } finally { await controller.stop(); }
});

test('auto sin foco permite un proveedor parcial, pero libera uno pausado por su política', async () => {
  let focus;
  const { controller, provider, events, locked, warnings } = setup({
    config: defaults,
    focusWatch: callback => { focus = callback; callback(false); return async () => {}; },
  });
  const original = provider.show;
  provider.show = async (colors, { focused }) => {
    provider.focusPaused = !focused;
    return focused ? original(colors) : [];
  };
  try {
    await controller.start();
    await controller.refresh();
    assert.equal(showCount(events), 0);
    assert.equal(locked(), false);
    assert.match(controller.status, /pausa/);
    assert.deepEqual(warnings, []);
    focus(true);
    await controller.lightQueue;
    assert.equal(showCount(events), 1);
    // The provider can subsequently route to a background-safe keyboard.
    provider.show = async colors => { provider.focusPaused = false; return original(colors); };
    focus(false);
    await controller.lightQueue;
    assert.equal(showCount(events), 2);
    assert.equal(locked(), true);
  } finally { await controller.stop(); }
});

test('hibernación: reintentos recrean el proveedor y se recuperan sin warning inicial', async () => {
  const recovered = deferred();
  const instances = [];
  let attempts = 0;
  const { controller, warnings } = setup({
    config: { ...defaults, focusOnly: false, recoveryDelayMs: 1 },
    providerFactory: () => {
      const instance = {
        closed: false,
        show: async () => {
          attempts++;
          if (attempts < 3) throw Object.assign(new Error('SDK waking up'), { retryable: true, code: 'CHROMA_ACCESS_TIMEOUT' });
          assert.ok(instances.slice(0, -1).every(previous => previous.closed));
          recovered.resolve();
          return ['keyboard'];
        },
        restore: async () => {},
        close: async () => { instance.closed = true; },
      };
      instances.push(instance);
      return instance;
    },
  });
  try {
    await controller.start();
    await controller.refresh();
    await bounded(recovered.promise);
    await controller.lightQueue;
    assert.equal(attempts, 3);
    assert.equal(instances.length, 3);
    assert.equal(controller.recoveryCount, 0);
    assert.deepEqual(warnings, []);
  } finally { await controller.stop(); }
});

test('agotados X reintentos se avisa una vez; refresh explícito inicia una recuperación nueva', async () => {
  const failed = deferred();
  const messages = [];
  let attempts = 0;
  let ready = false;
  const { controller } = setup({
    config: { ...defaults, focusOnly: false, recoveryAttempts: 2, recoveryDelayMs: 1 },
    notify: message => { messages.push(message); failed.resolve(); },
    providerFactory: () => ({
      show: async () => {
        attempts++;
        if (!ready) throw Object.assign(new Error('SDK unavailable'), { retryable: true });
        return ['keyboard'];
      },
      restore: async () => {}, close: async () => {},
    }),
  });
  try {
    await controller.start();
    await controller.refresh();
    await bounded(failed.promise);
    await controller.lightQueue;
    assert.equal(attempts, 3); // Initial call plus two retries.
    assert.equal(messages.length, 1);
    assert.match(controller.status, /2 reintentos/);
    await controller.refresh({ automatic: true });
    assert.equal(attempts, 3);
    ready = true;
    await controller.refresh();
    assert.equal(attempts, 4);
    assert.equal(controller.recoveryBlocked, false);
  } finally { await controller.stop(); }
});

test('permisos denegados no se reintentan automáticamente', async () => {
  let attempts = 0;
  const { controller, provider, warnings } = setup({ config: { ...defaults, focusOnly: false, recoveryDelayMs: 1 } });
  provider.show = async () => { attempts++; throw new Error('Access denied'); };
  try {
    await controller.start();
    await controller.refresh();
    await controller.refresh({ automatic: true });
    assert.equal(attempts, 1);
    assert.deepEqual(warnings, ['Access denied']);
    assert.equal(controller.recoveryBlocked, true);
  } finally { await controller.stop(); }
});

test('recoveryAttempts cero desactiva reintentos; off cancela una recuperación pendiente', async () => {
  for (const recoveryAttempts of [0, 3]) {
    let attempts = 0;
    const { controller, provider, warnings } = setup({ config: { ...defaults, focusOnly: false, recoveryAttempts } });
    provider.show = async () => { attempts++; throw Object.assign(new Error('Temporary outage'), { retryable: true }); };
    await controller.start();
    await controller.refresh();
    if (recoveryAttempts === 0) { assert.equal(warnings.length, 1); assert.equal(controller.recoveryBlocked, true); }
    else assert.equal(warnings.length, 0);
    await controller.stop();
    await controller.refresh({ automatic: true });
    assert.equal(attempts, 1);
    assert.equal(controller.enabled, false);
  }
});

test('defaults públicos: fondo tenue, foco automático y recuperación configurable', () => {
  const config = validateConfig({});
  assert.equal(config.focusOnly, 'auto');
  assert.deepEqual(config.chromaBackground, { red: 32, green: 32, blue: 32 });
  assert.equal(config.recoveryAttempts, 3);
  assert.equal(config.recoveryDelayMs, 1000);
  assert.equal(validateConfig({ focusOnly: false }).focusOnly, false);
  assert.equal(validateConfig({ focusOnly: true }).focusOnly, true);
  assert.equal(validateConfig({ chromaBackground: null }).chromaBackground, null);
  for (const invalid of [{ recoveryAttempts: -1 }, { recoveryAttempts: 11 }, { recoveryAttempts: 1.5 }, { recoveryDelayMs: 0 }, { recoveryDelayMs: 30001 }]) {
    assert.throws(() => validateConfig(invalid));
  }
});

test('config rechaza errores y carga ruta explícita sin tocar configuración OMP', async () => {
  for (const invalid of [{ enabled: 'yes' }, { port: -1 }, { timeoutMs: 2000 }, { pollIntervalMs: 0 }, { deviceNames: [null] }, { typo: true }, { provider: 'guess' }, { focusOnly: 'yes' }, { chromaBackground: { red: 256, green: 0, blue: 0 } }, { lockPort: 6742 }]) assert.throws(() => validateConfig(invalid));
  const dir = await mkdtemp(join(tmpdir(), 'omp-rgb-test-'));
  try {
    assert.equal((await loadConfig(dir, {})).port, 6742);
    await writeFile(join(dir, 'config.json'), JSON.stringify({ deviceNames: ['chosen keyboard'], port: 6744 }));
    const config = await loadConfig(dir, { OMP_RGB_QUOTA_CONFIG: 'config.json' });
    assert.deepEqual(config.deviceNames, ['chosen keyboard']);
    assert.equal(config.port, 6744);
    await assert.rejects(loadConfig(dir, { OMP_RGB_QUOTA_CONFIG: 'missing.json' }));
    await writeFile(join(dir, 'config.json'), '{');
    await assert.rejects(loadConfig(dir, { OMP_RGB_QUOTA_CONFIG: 'config.json' }));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('la configuración privada del checkout sirve fuera de él; proyecto y entorno la pueden sustituir', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omp-rgb-config-'));
  const plugin = join(root, 'plugin');
  const workspace = join(root, 'workspace');
  try {
    await mkdir(join(plugin, 'src'), { recursive: true });
    await mkdir(workspace);
    await copyFile(new URL('../src/config.mjs', import.meta.url), join(plugin, 'src', 'config.mjs'));
    await copyFile(new URL('../src/provider-utils.mjs', import.meta.url), join(plugin, 'src', 'provider-utils.mjs'));
    const { loadConfig: isolated } = await import(pathToFileURL(join(plugin, 'src', 'config.mjs')).href);
    assert.deepEqual((await isolated(workspace, {})).chromaBackground, { red: 32, green: 32, blue: 32 });
    await writeFile(join(plugin, 'omp-rgb-quota.local.json'), JSON.stringify({ chromaBackground: { red: 32, green: 32, blue: 32 } }));
    assert.deepEqual((await isolated(workspace, {})).chromaBackground, { red: 32, green: 32, blue: 32 });
    await writeFile(join(workspace, 'omp-rgb-quota.local.json'), JSON.stringify({ provider: 'openrgb' }));
    assert.equal((await isolated(workspace, {})).provider, 'openrgb');
    assert.deepEqual((await isolated(workspace, {})).chromaBackground, { red: 32, green: 32, blue: 32 });
    await writeFile(join(workspace, 'explicit.json'), JSON.stringify({ provider: 'icue' }));
    assert.equal((await isolated(workspace, { OMP_RGB_QUOTA_CONFIG: 'explicit.json' })).provider, 'icue');
    await writeFile(join(workspace, 'omp-rgb-quota.local.json'), '{');
    await assert.rejects(isolated(workspace, {}));
  } finally { await rm(root, { recursive: true, force: true }); }
});
