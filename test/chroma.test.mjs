import test from 'node:test';
import assert from 'node:assert/strict';
import { ChromaProvider } from '../src/chroma.mjs';
import { createAccessState } from '../src/chroma-sdk.mjs';

const NAME = 'Razer BlackWidow Chroma V2';
const keyboard = { id: 'physical-razer', name: NAME, vendor: 'razer' };
const WHITE = { red: 32, green: 32, blue: 32 };
const RED = { red: 255, green: 0, blue: 0 };
const BLACK = { red: 0, green: 0, blue: 0 };
const BAR = Array.from({ length: 12 }, (_, key) => key < 5 ? RED : BLACK);
function fixture(options = {}) {
  const calls = [];
  const sdk = {
    init: () => { calls.push('init'); return 0; },
    waitReady: async () => {},
    uninit: () => { calls.push('uninit'); return 0; },
    createKeyboardEffect: (effect, bytes, effectId) => { calls.push({ effect, bytes: Buffer.from(bytes), effectId }); return 0; },
    unload: () => { calls.push('unload'); },
  };
  const provider = new ChromaProvider({ platform: 'win32', inventory: async () => [keyboard], loadSdk: () => sdk, ...options });
  return { provider, sdk, calls };
}

test('probe descubre SDK sin inicializar ni modificar luces', async () => {
  const { provider, calls } = fixture();
  assert.deepEqual(await provider.probe(), { available: true, devices: [{ id: keyboard.id, name: NAME }], transport: 'native-dll' });
  assert.deepEqual(calls, []);
  assert.deepEqual(provider.capabilities, { replacesBackground: true });
  assert.equal(Object.isFrozen(provider.capabilities), true);
  assert.deepEqual(provider.background, WHITE);
  await provider.close();
});

test('ABI Custom Key: 45 %, blanco tenue predeterminado, solo F1-F5 rojas y F6-F12 negras', async () => {
  const { provider, calls } = fixture();
  assert.deepEqual(await provider.show(BAR), [NAME]);
  const effect = calls[1];
  assert.equal(effect.effect, 8);
  assert.equal(effect.effectId, null);
  assert.equal(effect.bytes.length, 6 * 22 * 4 * 2);
  for (let cell = 0; cell < 6 * 22; cell++) {
    assert.equal(effect.bytes.readUInt32LE(cell * 4), 0x202020);
    const key = effect.bytes.readUInt32LE((6 * 22 + cell) * 4);
    assert.equal(key, cell >= 3 && cell < 15 ? (cell < 8 ? 0x010000ff : 0x01000000) : 0);
  }
  await provider.close();
  assert.deepEqual(calls.slice(-2), ['uninit', 'unload']);
});

test('BGR nativo y snapshot de entrada no se alteran mientras espera el inventario', async () => {
  let finish;
  const { provider, calls } = fixture({ inventory: () => new Promise(resolve => { finish = resolve; }) });
  const colors = Array.from({ length: 12 }, () => ({ red: 1, green: 2, blue: 3 }));
  const pending = provider.show(colors);
  await Promise.resolve();
  colors[0].red = 99;
  finish([keyboard]);
  await pending;
  assert.equal(calls[1].bytes.readUInt32LE((6 * 22 + 3) * 4), 0x01030201);
  await provider.close();
});

test('fondo null e inputs incompletos se rechazan antes de cargar DLL', async () => {
  const { provider, calls } = fixture({ chromaBackground: null });
  await assert.rejects(provider.show(BAR), /chromaBackground/);
  for (const invalid of [null, [], Array(12), Array(12).fill({ red: 256, green: 0, blue: 0 })]) await assert.rejects(provider.show(invalid));
  assert.deepEqual(calls, []);
  await provider.close();
});

test('restore usa UnInit, permite nuevo show y no escribe un negro que pise Synapse', async () => {
  const { provider, calls } = fixture();
  await provider.show(BAR);
  await provider.restore();
  await provider.restore();
  await provider.show(BAR);
  assert.equal(calls.filter(call => call === 'init').length, 2);
  assert.equal(calls.filter(call => call === 'uninit').length, 1);
  assert.equal(calls.filter(call => call?.effect === 8).length, 2);
  await provider.close();
  await assert.rejects(provider.show(BAR), /cerrado|cancelada/);
});

test('sin DLL o en otro SO se declara unavailable, sin efectos ficticios', async () => {
  const missing = fixture({ loadSdk: () => null });
  assert.equal((await missing.provider.probe()).available, false);
  await missing.provider.close();
  const other = fixture({ platform: 'linux' });
  assert.equal((await other.provider.probe()).available, false);
  assert.deepEqual(other.calls, []);
  await other.provider.close();
});

test('no aplica colores antes de que Synapse conceda acceso tras Init', async () => {
  const { provider, sdk, calls } = fixture();
  let grant;
  let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  sdk.waitReady = () => new Promise(resolve => { grant = resolve; entered(); });
  const pending = provider.show(BAR);
  await waiting;
  assert.deepEqual(calls, ['init']);
  grant();
  await pending;
  assert.equal(calls[1].effect, 8);
  await provider.close();
});

test('el evento de acceso resuelve las esperas, pero la revocación obliga a esperar de nuevo', async () => {
  const state = createAccessState();
  const first = state.wait(1000);
  const second = state.wait(1000);
  state.update(true);
  await Promise.all([first, second]);
  state.update(false);
  await assert.rejects(state.wait(5), error => {
    assert.match(error.message, /no concedió acceso/);
    assert.equal(error.retryable, true);
    assert.equal(error.code, 'CHROMA_ACCESS_TIMEOUT');
    return true;
  });
  const abort = new AbortController();
  const pending = state.wait(1000, abort.signal);
  abort.abort();
  await assert.rejects(pending, error => {
    assert.match(error.message, /cancelada/);
    assert.equal(error.code, 'RGB_CANCELLED');
    assert.notEqual(error.retryable, true);
    return true;
  });
  await assert.rejects(state.wait(1000, abort.signal), error => {
    assert.equal(error.code, 'RGB_CANCELLED');
    assert.notEqual(error.retryable, true);
    return true;
  });
});

test('timeout de acceso tras hibernar libera la sesión sin reintentar dentro del SDK', async () => {
  const { provider, sdk, calls } = fixture();
  const access = createAccessState();
  sdk.waitReady = () => access.wait(5);
  sdk.uninit = () => { calls.push('uninit'); return 170; };
  await assert.rejects(provider.show(BAR), error => {
    assert.equal(error.code, 'CHROMA_ACCESS_TIMEOUT');
    assert.equal(error.retryable, true);
    assert.match(error.message, /devolver el control/);
    return true;
  });
  assert.deepEqual(calls, ['init', 'uninit']);
  sdk.uninit = () => { calls.push('uninit'); return 0; };
  await provider.close();
});

test('salir durante la espera de acceso cancela sin enviar un efecto tardío', async () => {
  const { provider, sdk, calls } = fixture();
  let entered;
  let cancel;
  const waiting = new Promise(resolve => { entered = resolve; });
  sdk.waitReady = () => new Promise((_, reject) => { cancel = () => reject(new Error('cancelada')); entered(); });
  sdk.cancelWait = () => cancel?.();
  const pending = provider.show(BAR);
  await waiting;
  const stopped = provider.close();
  await assert.rejects(pending, /cancelada/);
  await stopped;
  assert.ok(!calls.some(call => call?.effect));
  assert.deepEqual(calls, ['init', 'uninit', 'unload']);
});

test('un retorno rápido del foco reinicia una sesión cuya espera fue cancelada', async () => {
  const { provider, sdk, calls } = fixture();
  let cancelled = false;
  sdk.init = () => { cancelled = false; calls.push('init'); return 0; };
  sdk.waitReady = async () => { if (cancelled) throw new Error('cancelada'); };
  sdk.cancelWait = () => { cancelled = true; };
  await provider.show(BAR);
  provider.cancelPending();
  await provider.show(BAR);
  assert.equal(calls.filter(call => call === 'init').length, 2);
  assert.equal(calls.filter(call => call === 'uninit').length, 1);
  await provider.close();
});

test('permisos denegados y error al aplicar se propagan sin fallback y liberan sesión', async () => {
  const { provider, sdk, calls } = fixture();
  for (const code of [5, 4309]) {
    sdk.init = () => code;
    await assert.rejects(provider.show(BAR), error => {
      assert.match(error.message, /permite OMP/);
      assert.notEqual(error.retryable, true);
      return true;
    });
  }
  assert.deepEqual(calls, []);
  sdk.init = () => 0;
  sdk.createKeyboardEffect = () => 87;
  await assert.rejects(provider.show(BAR), error => {
    assert.match(error.message, /87/);
    assert.notEqual(error.retryable, true);
    return true;
  });
  assert.deepEqual(calls, ['uninit']);
  await provider.close();
});

for (const [result, code] of [[1062, 'CHROMA_SERVICE_NOT_ACTIVE'], [1167, 'CHROMA_DEVICE_NOT_CONNECTED'], [21, 'CHROMA_NOT_READY'], [170, 'CHROMA_BUSY'], [1460, 'CHROMA_TIMEOUT']]) {
  test(`estado temporal Chroma ${result} conserva su clasificación sin reintentar`, async () => {
    const { provider, sdk, calls } = fixture();
    sdk.createKeyboardEffect = () => { calls.push('effect'); return result; };
    await assert.rejects(provider.show(BAR), { retryable: true, code });
    assert.deepEqual(calls, ['init', 'effect', 'uninit']);
    await provider.close();
  });
}

test('protege el broadcast contra un segundo teclado Razer y respeta selección', async () => {
  const many = fixture({ inventory: async () => [keyboard, { ...keyboard, id: 'second' }] });
  await assert.rejects(many.provider.show(BAR), /todos los teclados/);
  assert.deepEqual(many.calls, []);
  await many.provider.close();
  const unselected = fixture({ deviceNames: ['Corsair K60 RGB Pro'] });
  assert.deepEqual(await unselected.provider.show(BAR), []);
  assert.deepEqual(unselected.calls, []);
  await unselected.provider.close();
  const unsupported = fixture({ deviceNames: ['Razer Huntsman'], inventory: async () => [{ ...keyboard, name: 'Razer Huntsman' }] });
  await assert.rejects(unsupported.provider.show(BAR), /solo admite/);
  await unsupported.provider.close();
});

test('hotplug elimina el efecto antes de abandonar un teclado desconectado', async () => {
  let inventory = [keyboard];
  const { provider, calls } = fixture({ inventory: async () => inventory });
  await provider.show(BAR);
  inventory = [];
  assert.deepEqual(await provider.show(BAR), []);
  assert.equal(calls.at(-1), 'uninit');
  await provider.close();
});

test('close durante inventario no permite inicializar ni escribir después', async () => {
  let finish;
  const { provider, calls } = fixture({ inventory: () => new Promise(resolve => { finish = resolve; }) });
  const pending = provider.show(BAR);
  await Promise.resolve();
  const closed = provider.close();
  finish([keyboard]);
  await assert.rejects(pending, { code: 'RGB_CANCELLED' });
  await closed;
  assert.deepEqual(calls, []);
});
