import test from 'node:test';
import assert from 'node:assert/strict';
import { RgbProvider } from '../src/providers.mjs';
import { createEnvironmentProbe } from '../src/environment.mjs';

const RAZER = 'Razer BlackWidow Chroma V2';
const CORSAIR = 'Corsair K60 RGB Pro';
const colors = Array.from({ length: 12 }, () => ({ red: 255, green: 0, blue: 0 }));
function sdk(name, { available = true, devices = [name] } = {}) {
  const calls = [];
  return {
    calls,
    capabilities: Object.freeze({ replacesBackground: name === RAZER }),
    probe: async () => ({ available, devices: devices.map(name => ({ id: name, name })) }),
    show: async () => { calls.push('show'); return devices; },
    restore: async () => { calls.push('restore'); },
    close: async () => { calls.push('close'); },
  };
}
function setup(config = {}, state = {}) {
  const environment = { keyboards: [{ name: RAZER, vendor: 'razer' }, { name: CORSAIR, vendor: 'corsair' }], apps: { chroma: true, icue: true }, ...state };
  const chroma = sdk(RAZER);
  const icue = sdk(CORSAIR);
  const fallback = sdk('Other');
  const options = [];
  const provider = new RgbProvider(config, { chroma, icue, environment: async () => environment, openrgb: config => { options.push(config); return fallback; } });
  return { provider, chroma, icue, fallback, options, environment };
}

test('dos fabricantes usan simultáneamente sus SDK, sin abrir OpenRGB', async () => {
  const { provider, chroma, icue, options } = setup();
  assert.deepEqual(await provider.show(colors), [RAZER, CORSAIR]);
  assert.equal(options.length, 0);
  await provider.restore();
  assert.deepEqual(chroma.calls, ['show', 'restore']);
  assert.deepEqual(icue.calls, ['show', 'restore']);
  await provider.close();
});

test('filtrar teclado no toca el otro fabricante', async () => {
  const { provider, chroma, icue } = setup({ deviceNames: [RAZER] });
  assert.deepEqual(await provider.show(colors), [RAZER]);
  assert.deepEqual(icue.calls, []);
  await provider.restore();
  assert.deepEqual(chroma.calls, ['show', 'restore']);
  await provider.close();
});

test('la ausencia del SDK permite alternativa solo con la aplicación cerrada', async () => {
  const { provider, chroma, options, environment } = setup({ deviceNames: [RAZER] });
  chroma.probe = async () => ({ available: false, devices: [] });
  await assert.rejects(provider.show(colors), error => error.retryable !== true);
  assert.equal(options.length, 0);
  environment.apps.chroma = false;
  await provider.show(colors);
  assert.deepEqual(options[0].deviceNames, [RAZER]);
  await provider.close();
});

test('permisos denegados nunca disparan OpenRGB y un fallo revierte ambas capas', async () => {
  const { provider, chroma, icue, options } = setup();
  icue.show = async () => { throw new Error('SDK denegado'); };
  await assert.rejects(provider.show(colors), /denegado/);
  assert.deepEqual(chroma.calls, ['show', 'restore']);
  assert.ok(icue.calls.includes('restore'));
  assert.equal(options.length, 0);
  chroma.probe = async () => { throw new Error('Activa permisos Chroma'); };
  await assert.rejects(provider.show(colors), /permisos/);
  assert.equal(options.length, 0);
  await provider.close();
});

test('un error de detección tras mostrar luces libera la capa activa', async () => {
  const { provider, chroma, options } = setup({ deviceNames: [RAZER] });
  await provider.show(colors);
  chroma.probe = async () => { throw new Error('SDK sin permisos'); };
  await assert.rejects(provider.show(colors), /permisos/);
  assert.deepEqual(chroma.calls, ['show', 'restore']);
  assert.equal(options.length, 0);
  await provider.close();
});

test('un modelo desenchufado no provoca conexión al servidor OpenRGB', async () => {
  const { provider, options } = setup({}, { keyboards: [{ name: RAZER, vendor: 'razer' }] });
  assert.deepEqual(await provider.show(colors), [RAZER]);
  assert.equal(options.length, 0);
  await provider.close();
});

test('modo explícito y teclado no nativo se enrutan sin escribir desde dos proveedores', async () => {
  const selected = setup({ provider: 'openrgb' });
  await selected.provider.show(colors);
  assert.deepEqual(selected.chroma.calls, []);
  assert.deepEqual(selected.icue.calls, []);
  await selected.provider.close();
  const custom = setup({ deviceNames: ['Custom keyboard'] }, { keyboards: [], apps: { chroma: false, icue: false } });
  await custom.provider.show(colors);
  assert.deepEqual(custom.options[0].deviceNames, ['Custom keyboard']);
  await custom.provider.close();
});

test('cambio de proveedor devuelve primero la capa anterior', async () => {
  const { provider, chroma, environment } = setup({ deviceNames: [RAZER] });
  await provider.show(colors);
  chroma.probe = async () => ({ available: false, devices: [] });
  environment.apps.chroma = false;
  await provider.show(colors);
  assert.deepEqual(chroma.calls, ['show', 'restore']);
  await provider.close();
});

test('auto mantiene iCUE sin foco y no inicializa el lienzo completo de Chroma', async () => {
  const { provider, chroma, icue } = setup();
  chroma.probe = async () => { throw new Error('Chroma must stay untouched without focus'); };
  assert.deepEqual(await provider.show(colors, { focused: false }), [CORSAIR]);
  assert.deepEqual(chroma.calls, []);
  assert.deepEqual(icue.calls, ['show']);
  assert.equal(provider.focusPaused, false);
  await provider.close();
});

test('auto al perder foco restaura solo Razer y conserva la capa parcial iCUE', async () => {
  const { provider, chroma, icue } = setup();
  await provider.show(colors);
  assert.deepEqual(await provider.show(colors, { focused: false }), [CORSAIR]);
  assert.deepEqual(chroma.calls, ['show', 'restore']);
  assert.ok(!icue.calls.includes('restore'));
  await provider.close();
});

test('Chroma sin foco queda pausado, no se confunde con teclado inexistente', async () => {
  const { provider, chroma } = setup({ provider: 'chroma' });
  assert.deepEqual(await provider.show(colors, { focused: false }), []);
  assert.equal(provider.focusPaused, true);
  assert.deepEqual(chroma.calls, []);
  assert.deepEqual(await provider.show(colors, { focused: true }), [RAZER]);
  assert.equal(provider.focusPaused, false);
  await provider.close();
});

test('focusOnly true o false fuerza la política para todos los proveedores', async () => {
  for (const focusOnly of [true, false]) {
    const { provider, chroma, icue } = setup({ focusOnly });
    assert.deepEqual(await provider.show(colors, { focused: false }), focusOnly ? [] : [RAZER, CORSAIR]);
    assert.equal(provider.focusPaused, focusOnly);
    if (focusOnly) { assert.deepEqual(chroma.calls, []); assert.deepEqual(icue.calls, []); }
    await provider.close();
  }
});

test('OpenRGB con control selectivo sigue visible sin foco, incluso en hardware Razer', async () => {
  const selected = setup({ provider: 'openrgb' });
  assert.deepEqual(await selected.provider.show(colors, { focused: false }), ['Other']);
  assert.equal(selected.provider.focusPaused, false);
  await selected.provider.close();
  const fallback = setup({ deviceNames: [RAZER] }, { keyboards: [{ name: RAZER, vendor: 'razer' }], apps: { chroma: false, icue: false } });
  assert.deepEqual(await fallback.provider.show(colors, { focused: false }), ['Other']);
  assert.deepEqual(fallback.options[0].deviceNames, [RAZER]);
  await fallback.provider.close();
});

test('timeout iCUE conserva clasificación recuperable sin recurrir a OpenRGB', async () => {
  const { provider, icue, options } = setup({ provider: 'icue' });
  icue.probe = async () => ({ available: false, devices: [], reason: 'Waking up', retryable: true, code: 'ICUE_CONNECTION_TIMEOUT' });
  await assert.rejects(provider.show(colors), error => error.retryable === true && error.code === 'ICUE_CONNECTION_TIMEOUT');
  assert.equal(options.length, 0);
  await provider.close();
});

test('inventario cacheado agrupa consultas simultáneas y falla sin datos parciales', async () => {
  let calls = 0;
  const probe = createEnvironmentProbe({ platform: 'win32', execute: async () => { calls++; return { stdout: JSON.stringify({ keyboards: [], apps: { chroma: false, icue: false } }) }; } });
  await Promise.all([probe(), probe()]);
  await probe();
  assert.equal(calls, 1);
  const invalid = createEnvironmentProbe({ platform: 'win32', execute: async () => ({ stdout: 'PRIVATE broken output' }) });
  await assert.rejects(invalid(), error => !error.message.includes('PRIVATE'));
});
