import test from 'node:test';
import assert from 'node:assert/strict';
import { IcueProvider } from '../src/icue.mjs';

const leds = Array.from({ length: 12 }, (_, index) => index + 2);
const colors = Array.from({ length: 12 }, (_, index) => ({ red: index, green: 0, blue: 255 - index }));
const keyboard = (id = 'k60', model = 'K60 RGB PRO') => ({ id, model, type: 1, serial: '', ledCount: 104, channelCount: 0 });

function fixture(options = {}) {
  const calls = [];
  let callback;
  let devices = options.devices ?? [keyboard()];
  const sdk = {
    CorsairDeviceType: { CDT_Keyboard: 1 },
    CorsairLedId_Keyboard: Object.fromEntries(leds.map((id, index) => [`CLK_F${index + 1}`, id])),
    CorsairConnect(fn) {
      calls.push(['connect']);
      callback = fn;
      if (options.connectError) return { error: options.connectError };
      for (const state of options.states ?? [2, 6]) fn({ data: { state, details: {} } });
      return { error: 0 };
    },
    CorsairDisconnect() { calls.push(['disconnect']); return { error: 0 }; },
    CorsairGetDevices(filter) {
      calls.push(['devices', filter]);
      return { error: options.devicesError ?? 0, data: devices };
    },
    CorsairGetLedPositions(id) {
      calls.push(['positions', id]);
      const available = options.positions?.[id] ?? [...leds, 1, 40];
      return { error: 0, data: available.map(id => ({ id, cx: 0, cy: 0 })) };
    },
    CorsairSetLayerPriority(priority) { calls.push(['priority', priority]); return { error: 0 }; },
    CorsairSetLedColors(id, values) {
      calls.push(['colors', id, structuredClone(values)]);
      return { error: options.writeError ?? 0 };
    },
  };
  const provider = new IcueProvider({ platform: 'win32', nativeTimeoutMs: 30, loadSdk: async () => sdk, ...options.config });
  return {
    sdk, provider, calls,
    emit: state => callback({ data: { state, details: {} } }),
    setDevices: value => { devices = value; },
    writes: () => calls.filter(call => call[0] === 'colors'),
  };
}

function cleanup(t, fixture) {
  t.after(() => fixture.provider.close());
  return fixture;
}

test('probe usa la sesión real, solo enumera teclados y no escribe iluminación', async t => {
  const f = cleanup(t, fixture({ devices: [keyboard(), keyboard('other', 'K95 RGB'), { id: 'mouse', model: 'K60 RGB PRO', type: 2 }] }));
  assert.deepEqual(await f.provider.probe(), { available: true, devices: [{ id: 'k60', name: 'K60 RGB PRO' }] });
  assert.deepEqual(f.calls, [['connect'], ['devices', { deviceTypeMask: 1 }]]);
  assert.deepEqual(f.provider.capabilities, { replacesBackground: false });
  assert.equal(Object.isFrozen(f.provider.capabilities), true);
});

test('selección por nombre normalizado y escritura exclusiva F1–F12 con alfa opaco incluso apagadas', async t => {
  const f = cleanup(t, fixture({ devices: [keyboard(), keyboard('other', 'K95 RGB')] }));
  const off = colors.map(() => ({ red: 0, green: 0, blue: 0 }));
  assert.deepEqual(await f.provider.show(off), ['K60 RGB PRO']);
  assert.deepEqual(f.calls.filter(call => call[0] === 'priority'), [['priority', 128]]);
  assert.deepEqual(f.writes(), [['colors', 'k60', leds.map(id => ({ id, r: 0, g: 0, b: 0, a: 255 }))]]);
  assert.deepEqual(off, colors.map(() => ({ red: 0, green: 0, blue: 0 })));
});

test('scope explícito amplía modelos y excluye el K60 por defecto', async t => {
  const f = cleanup(t, fixture({
    devices: [keyboard(), keyboard('k95', 'CORSAIR K95-RGB')],
    config: { deviceNames: ['k95 rgb'] },
  }));
  assert.deepEqual(await f.provider.show(colors), ['CORSAIR K95-RGB']);
  assert.deepEqual(f.writes().map(call => call[1]), ['k95']);
  assert.deepEqual(f.writes()[0][2], colors.map((color, index) => ({ id: leds[index], r: color.red, g: color.green, b: color.blue, a: 255 })));
});

test('sin targets sigue disponible y no cambia la prioridad ni LEDs', async t => {
  const f = cleanup(t, fixture({ devices: [] }));
  assert.deepEqual(await f.provider.probe(), { available: true, devices: [] });
  assert.deepEqual(await f.provider.show(colors), []);
  await f.provider.restore();
  assert.equal(f.writes().length, 0);
  assert.equal(f.calls.some(call => call[0] === 'priority'), false);
});

test('restore libera con alfa cero, no lee snapshot, y show puede recuperar la capa', async t => {
  const f = cleanup(t, fixture());
  await f.provider.show(colors);
  await f.provider.restore();
  assert.deepEqual(f.writes()[1], ['colors', 'k60', leds.map(id => ({ id, r: 0, g: 0, b: 0, a: 0 }))]);
  await f.provider.restore();
  assert.equal(f.writes().length, 2);
  await f.provider.show(colors);
  assert.deepEqual(f.writes()[2], f.writes()[0]);
  await f.provider.close();
  assert.equal(f.calls.filter(call => call[0] === 'disconnect').length, 1);
  await assert.rejects(f.provider.show(colors), /cerrado/);
  assert.equal(f.writes().length, 3);
});

test('hotplug se vuelve a enumerar en cada show y restore no escribe sobre sustitutos', async t => {
  const f = cleanup(t, fixture());
  await f.provider.show(colors);
  f.setDevices([keyboard('replacement')]);
  await f.provider.restore();
  assert.equal(f.writes().length, 1);
  await f.provider.show(colors);
  assert.equal(f.writes()[1][1], 'replacement');
});

test('F ausente rechaza todos los targets antes de cualquier escritura', async t => {
  const f = cleanup(t, fixture({
    devices: [keyboard(), keyboard('incomplete')], positions: { incomplete: leds.slice(0, 11) },
  }));
  await assert.rejects(f.provider.show(colors), /doce teclas F1–F12/);
  assert.equal(f.writes().length, 0);
  assert.equal(f.calls.some(call => call[0] === 'priority'), false);
});

test('posiciones se consultan de nuevo tras cambios de dispositivo', async t => {
  const positions = {};
  const f = cleanup(t, fixture({ positions }));
  await f.provider.show(colors);
  positions.k60 = leds.slice(1);
  await assert.rejects(f.provider.show(colors), /F1–F12/);
  assert.equal(f.writes().length, 1);
});

test('CSS_ConnectionRefused da instrucciones y desconecta sin fallback', async t => {
  const f = cleanup(t, fixture({ states: [2, 4] }));
  await assert.rejects(f.provider.probe(), error => {
    assert.match(error.message, /Activa Software\/Game Integrations/);
    assert.notEqual(error.retryable, true);
    return true;
  });
  assert.deepEqual(f.calls, [['connect'], ['disconnect']]);
});

for (const [error, message] of [[2, /denegó el control/], [3, /protocolo/], [7, /denegó el permiso/], [1, /no está conectada/]]) {
  test(`error SDK ${error} nunca se presenta como unavailable`, async t => {
    const f = cleanup(t, fixture({ devicesError: error }));
    await assert.rejects(f.provider.probe(), failure => {
      assert.match(failure.message, message);
      assert.equal(failure.retryable === true, error === 1);
      if (error === 1) assert.equal(failure.code, 'ICUE_NOT_CONNECTED');
      return true;
    });
    assert.equal(f.writes().length, 0);
  });
}

test('rechazo al escribir se propaga sin fallback', async t => {
  const f = cleanup(t, fixture({ writeError: 2 }));
  await assert.rejects(f.provider.show(colors), /denegó el control/);
});

test('espera callbacks con evt.data.state; conectar no basta', async t => {
  const f = cleanup(t, fixture({ states: [2] }));
  const pending = f.provider.probe();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, [['connect']]);
  f.emit(6);
  assert.equal((await pending).available, true);
});

test('probes concurrentes esperan la misma sesión sin rechazar el estado Connecting', async t => {
  const f = cleanup(t, fixture({ states: [2] }));
  const first = f.provider.probe();
  await new Promise(resolve => setImmediate(resolve));
  const second = f.provider.probe();
  f.emit(6);
  assert.deepEqual(await Promise.all([first, second]), [
    { available: true, devices: [{ id: 'k60', name: 'K60 RGB PRO' }] },
    { available: true, devices: [{ id: 'k60', name: 'K60 RGB PRO' }] },
  ]);
  assert.equal(f.calls.filter(call => call[0] === 'connect').length, 1);
});

test('CSS_Timeout indica ausencia y libera el callback nativo', async t => {
  const f = cleanup(t, fixture({ states: [2, 3] }));
  const result = await f.provider.probe();
  assert.equal(result.available, false);
  assert.match(result.reason, /CSS_Timeout/);
  assert.equal(result.retryable, true);
  assert.equal(result.code, 'ICUE_CONNECTION_TIMEOUT');
  assert.deepEqual(f.calls, [['connect'], ['disconnect']]);
});

test('show conserva la clasificación del CSS_Timeout sin reintentar ni escribir', async t => {
  const f = cleanup(t, fixture({ states: [2, 3] }));
  await assert.rejects(f.provider.show(colors), { retryable: true, code: 'ICUE_CONNECTION_TIMEOUT' });
  assert.deepEqual(f.calls, [['connect'], ['disconnect']]);
});

test('CSS_ConnectionLost es temporal, distinto de CE_5 rechazado', async t => {
  const lost = cleanup(t, fixture());
  await lost.provider.probe();
  lost.emit(5);
  await assert.rejects(lost.provider.show(colors), { retryable: true, code: 'ICUE_CONNECTION_LOST' });
  assert.equal(lost.writes().length, 0);
  const rejected = cleanup(t, fixture({ writeError: 5 }));
  await assert.rejects(rejected.provider.show(colors), error => {
    assert.match(error.message, /rechazó la operación/);
    assert.notEqual(error.retryable, true);
    return true;
  });
});

test('CE_DeviceNotFound tras hibernar es temporal y no reintenta escrituras', async t => {
  const f = cleanup(t, fixture({ writeError: 6 }));
  await assert.rejects(f.provider.show(colors), { retryable: true, code: 'ICUE_DEVICE_NOT_FOUND' });
  assert.equal(f.writes().length, 1);
});

test('desconectar no oculta el error temporal de conexión', async t => {
  const f = cleanup(t, fixture({ states: [2, 5] }));
  f.sdk.CorsairDisconnect = () => ({ error: 7 });
  await assert.rejects(f.provider.probe(), { retryable: true, code: 'ICUE_CONNECTION_LOST' });
});

test('excepciones del SDK conservan code y retryable al sanear el mensaje', async t => {
  const f = cleanup(t, fixture());
  f.sdk.CorsairGetDevices = () => { throw Object.assign(new Error('private'), { retryable: true, code: 'ICUE_NOT_CONNECTED' }); };
  await assert.rejects(f.provider.probe(), error => {
    assert.equal(error.retryable, true);
    assert.equal(error.code, 'ICUE_NOT_CONNECTED');
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
});

test('un plazo local sin CSS_Timeout es error, y limpia la sesión', async t => {
  const f = cleanup(t, fixture({ states: [2], config: { nativeTimeoutMs: 5 } }));
  await assert.rejects(f.provider.probe(), error => {
    assert.match(error.message, /dentro del plazo/);
    assert.equal(error.retryable, true);
    assert.equal(error.code, 'ICUE_CONNECTION_TIMEOUT');
    return true;
  });
  assert.deepEqual(f.calls, [['connect'], ['disconnect']]);
});

test('fallo inmediato de Connect no deja promesas rechazadas ni sesión activa', async t => {
  const f = cleanup(t, fixture({ connectError: 3 }));
  await assert.rejects(f.provider.probe(), /protocolo/);
  assert.deepEqual(f.calls, [['connect']]);
});

test('pérdida y reconexión por callback invalidan restauraciones antiguas', async t => {
  const f = cleanup(t, fixture());
  await f.provider.show(colors);
  f.emit(5);
  await f.provider.restore();
  await assert.rejects(f.provider.show(colors), /perdió la conexión/);
  assert.equal(f.writes().length, 1);
  f.emit(6);
  await f.provider.restore();
  assert.equal(f.writes().length, 1);
  await f.provider.show(colors);
  assert.equal(f.writes().length, 2);
  assert.equal(f.calls.filter(call => call[0] === 'priority').length, 2);
});

test('close durante conexión aborta espera, desconecta una vez y nunca escribe', async () => {
  const f = fixture({ states: [2] });
  const pending = f.provider.probe();
  const rejection = assert.rejects(pending, /conexión|cerrado/);
  await new Promise(resolve => setImmediate(resolve));
  await f.provider.close();
  await rejection;
  await f.provider.close();
  assert.deepEqual(f.calls, [['connect'], ['disconnect']]);
});

test('SDK ausente y plataforma incompatible no intentan conexión', async () => {
  const absent = new IcueProvider({ platform: 'win32', loadSdk: async () => null });
  assert.equal((await absent.probe()).available, false);
  const otherOs = new IcueProvider({ platform: 'linux', loadSdk: async () => { throw new Error('No debe cargarse'); } });
  assert.equal((await otherOs.probe()).available, false);
  await absent.close();
  await otherOs.close();
});

test('fallos de carga y excepciones nativas se sanitizan sin ocultar errores', async t => {
  const broken = new IcueProvider({ platform: 'win32', loadSdk: async () => { throw new Error('secret/path'); } });
  await assert.rejects(broken.probe(), error => /SDK oficial/.test(error.message) && !error.message.includes('secret'));
  await broken.close();
  const f = cleanup(t, fixture());
  f.sdk.CorsairGetDevices = () => { throw new Error('secret/path'); };
  await assert.rejects(f.provider.probe(), error => /fallo del SDK/.test(error.message) && !error.message.includes('secret'));
});

test('colores inválidos se rechazan antes de conectar', async t => {
  const f = cleanup(t, fixture());
  await assert.rejects(f.provider.show(colors.slice(1)), /12 colores/);
  await assert.rejects(f.provider.show(colors.map(color => ({ ...color, red: -1 }))), /canales RGB/);
  assert.deepEqual(f.calls, []);
});
