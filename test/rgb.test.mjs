import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter, once } from 'node:events';
import { OpenRgbProvider } from '../src/rgb.mjs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';

const RED = { red: 255, green: 0, blue: 0 };
const BAR = Array.from({ length: 12 }, (_, key) => key < 5 ? RED : { red: 0, green: 0, blue: 0 });
const NAMES = ['Razer BlackWidow Chroma V2', 'Corsair K60 RGB Pro'];
const u16 = value => { const b = Buffer.alloc(2); b.writeUInt16LE(value); return b; };
const u32 = value => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; };
const string = value => { const b = Buffer.from(`${value}\0`); return Buffer.concat([u16(b.length), b]); };

function keyboard(name = NAMES[0], overrides = {}) {
  const leds = ['Key: A', ...Array.from({ length: 12 }, (_, key) => `Key: F${12 - key}`), 'Key: Space'];
  return {
    name, serial: `${name}-serial`, location: `usb:${name}`, type: 5,
    modes: ['Direct', 'Rainbow'], activeMode: 0, leds,
    colors: leds.map((_, index) => ({ red: index + 10, green: index + 20, blue: index + 30 })),
    ...overrides,
  };
}

// A protocol-v3 fixture, not an SDK mock: the production SDK decodes every
// controller and emits the same single-LED packets a real OpenRGB server sees.
function controller(device) {
  const modes = device.modes.map((name, index) => Buffer.concat([
    string(name), u32(index), ...Array.from({ length: 11 }, () => u32(0)), u16(0),
  ]));
  const body = Buffer.concat([
    u32(device.type), ...[device.name, 'vendor', 'description', '1', device.serial, device.location].map(string),
    u16(modes.length), u32(device.activeMode), ...modes, u16(0),
    u16(device.leds.length), ...device.leds.map((name, index) => Buffer.concat([string(name), u32(200 + index)])),
    u16(device.colors.length), ...device.colors.map(({ red, green, blue }) => Buffer.from([red, green, blue, 0])),
  ]);
  return Buffer.concat([u32(body.length + 4), body]);
}

async function fixture(t, devices = [keyboard()]) {
  const state = { devices, packets: [], writes: [], sockets: new Set(), behavior: undefined, connections: 0 };
  const events = new EventEmitter();
  const server = net.createServer(socket => {
    state.connections++;
    state.sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => { state.sockets.delete(socket); events.emit('change'); });
    let pending = Buffer.alloc(0);
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 16) {
        assert.equal(pending.toString('ascii', 0, 4), 'ORGB');
        const length = pending.readUInt32LE(12);
        if (pending.length < length + 16) break;
        const packet = {
          deviceId: pending.readUInt32LE(4), command: pending.readUInt32LE(8),
          body: pending.subarray(16, 16 + length),
        };
        pending = pending.subarray(16 + length);
        state.packets.push(packet);
        const action = state.behavior?.(packet, socket);
        events.emit('change');
        if (action === 'ignore') continue;
        if (action === 'disconnect') { socket.destroy(); return; }
        let response;
        switch (packet.command) {
          case 40:
            assert.ok(packet.body.readUInt32LE() >= 3);
            response = u32(3);
            break;
          case 50: break;
          case 0: response = u32(state.devices.length); break;
          case 1:
            assert.equal(packet.body.readUInt32LE(), 3);
            if (!state.devices[packet.deviceId]) { socket.destroy(); return; }
            response = controller(state.devices[packet.deviceId]);
            break;
          case 1052: {
            assert.equal(packet.body.length, 8);
            const index = packet.body.readUInt32LE();
            const color = { red: packet.body[4], green: packet.body[5], blue: packet.body[6] };
            const device = state.devices[packet.deviceId];
            assert.ok(device?.leds[index], 'single LED index must exist');
            device.colors[index] = color;
            state.writes.push({ deviceId: packet.deviceId, index, name: device.leds[index], color });
            events.emit('change');
            break;
          }
          default: assert.fail(`Forbidden/unexpected command ${packet.command}`);
        }
        if (response) {
          const header = Buffer.concat([Buffer.from('ORGB'), u32(packet.deviceId), u32(packet.command), u32(response.length)]);
          socket.write(Buffer.concat([header, response]));
        }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  state.port = server.address().port;
  const provider = new OpenRgbProvider({ port: state.port, timeoutMs: 120 });
  state.provider = provider;
  state.until = async predicate => {
    if (predicate()) return;
    await new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timer);
        events.off('change', check);
        error ? reject(error) : resolve();
      };
      const check = () => { if (predicate()) finish(); };
      const timer = setTimeout(() => finish(new Error('Fixture condition timed out')), 1500);
      events.on('change', check);
      check();
    });
  };
  t.after(async () => {
    await provider.close();
    for (const socket of state.sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return state;
}

function assertFunctionColors(device, colors) {
  for (let key = 0; key < 12; key++) {
    const index = device.leds.findIndex(name => new RegExp(`^(?:Key: )?F${key + 1}$`, 'i').test(name));
    assert.deepEqual(device.colors[index], colors[key]);
  }
}

test('diagnóstico CLI usa la sonda de capacidades sin cambiar luces ni modo', async t => {
  const f = await fixture(t);
  await mkdir(resolve('.cache/tmp'), { recursive: true });
  const dir = await mkdtemp(resolve('.cache/tmp/openrgb-cli-'));
  try {
    const config = join(dir, 'config.json');
    await writeFile(config, JSON.stringify({ provider: 'openrgb', port: f.port }));
    const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../src/devices.mjs', import.meta.url))], {
      env: { ...process.env, OMP_RGB_QUOTA_CONFIG: config },
      timeout: 5000,
      windowsHide: true,
    });
    const data = JSON.parse(stdout);
    assert.equal(data.devices[0].capabilities.functionKeysIndividuallyAddressable, true);
    assert.equal(data.devices[0].capabilities.preservesOtherStaticColors, true);
    assert.equal(f.writes.length, 0);
    assert.ok(!f.packets.some(packet => packet.command === 1052));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('real SDK/v3 updates both models by LED names, preserves other LEDs, and restores originals', async t => {
  const devices = NAMES.map(name => keyboard(name));
  const originals = structuredClone(devices);
  const f = await fixture(t, devices);
  assert.deepEqual(await f.provider.show(BAR), NAMES);
  await f.until(() => f.writes.length === 24);
  for (let index = 0; index < devices.length; index++) {
    assertFunctionColors(devices[index], BAR);
    assert.deepEqual(devices[index].colors[0], originals[index].colors[0]);
    assert.deepEqual(devices[index].colors.at(-1), originals[index].colors.at(-1));
  }
  await f.provider.show(Array(12).fill(RED));
  await f.until(() => f.writes.length === 48);
  assert.deepEqual(await f.provider.restore(), NAMES);
  await f.until(() => f.writes.length === 72);
  assert.deepEqual(devices, originals);
  assert.deepEqual(await f.provider.restore(), []);
  assert.ok(f.packets.every(({ command }) => [0, 1, 40, 50, 1052].includes(command)));
});

test('probe reports both selected models without changing colors or modes', async t => {
  const devices = [...NAMES.map(name => keyboard(name)), keyboard('Unselected keyboard')];
  const originals = structuredClone(devices);
  const f = await fixture(t, devices);
  assert.deepEqual(f.provider.capabilities, { replacesBackground: false });
  assert.equal(Object.isFrozen(f.provider.capabilities), true);
  assert.throws(() => { f.provider.capabilities = { replacesBackground: true }; }, TypeError);
  assert.deepEqual(await f.provider.probe(), {
    available: true,
    devices: NAMES.map((name, id) => ({
      id, name,
      capabilities: {
        functionKeysIndividuallyAddressable: true,
        directModeAvailable: true,
        directModeActive: true,
        preservesOtherStaticColors: true,
      },
    })),
  });
  assert.deepEqual(devices, originals);
  assert.equal(f.writes.length, 0);
  assert.ok(f.packets.every(({ command }) => [0, 1, 40, 50].includes(command)));
  assert.deepEqual(await f.provider.restore(), []);
  assert.equal(f.writes.length, 0);
});

test('probe derives capabilities from current LED names and Direct mode, not the model', async t => {
  const device = keyboard('Unknown manufacturer keyboard');
  const f = await fixture(t, [device]);
  const provider = new OpenRgbProvider({ port: f.port, timeoutMs: 120, deviceNames: [device.name] });
  t.after(() => provider.close());
  const capabilities = async () => (await provider.probe()).devices[0].capabilities;
  assert.equal((await capabilities()).functionKeysIndividuallyAddressable, true);
  device.leds[1] = 'Key: Unnamed';
  assert.deepEqual(await capabilities(), {
    functionKeysIndividuallyAddressable: false, directModeAvailable: true,
    directModeActive: true, preservesOtherStaticColors: false,
  });
  device.leds[1] = 'Key: F1';
  assert.equal((await capabilities()).functionKeysIndividuallyAddressable, false);
  device.leds[1] = 'Key: F12';
  device.activeMode = 1;
  assert.deepEqual(await capabilities(), {
    functionKeysIndividuallyAddressable: false, directModeAvailable: true,
    directModeActive: false, preservesOtherStaticColors: false,
  });
  device.modes = ['Static', 'Rainbow'];
  assert.equal((await capabilities()).directModeAvailable, false);
  device.modes = [' dIrEcT ', 'Rainbow'];
  device.activeMode = 0;
  assert.equal((await capabilities()).preservesOtherStaticColors, true);
  device.serial = '';
  device.location = '';
  assert.equal((await capabilities()).preservesOtherStaticColors, false);
  assert.equal(f.writes.length, 0);
  assert.ok(f.packets.every(({ command }) => [0, 1, 40, 50].includes(command)));
});

test('probe rediscovers hotplugged targets and does not erase pending restoration', async t => {
  const f = await fixture(t, []);
  assert.deepEqual(await f.provider.probe(), { available: true, devices: [] });
  const device = keyboard();
  const original = structuredClone(device.colors);
  f.devices = [device];
  await f.provider.show(BAR);
  await f.until(() => f.writes.length === 12);
  await f.provider.probe();
  assert.equal(f.writes.length, 12);
  await f.provider.restore();
  await f.until(() => f.writes.length === 24);
  assert.deepEqual(device.colors, original);
  f.devices = [];
  assert.deepEqual(await f.provider.probe(), { available: true, devices: [] });
});

test('exact case-insensitive targets and configurable names ignore unrelated devices', async t => {
  const devices = [keyboard(NAMES[0].toUpperCase()), keyboard('Custom keyboard'), keyboard(`${NAMES[1]} SE`), keyboard(NAMES[1], { type: 6 })];
  const f = await fixture(t, devices);
  assert.deepEqual(await f.provider.show(BAR), [NAMES[0].toUpperCase()]);
  await f.until(() => f.writes.length === 12);
  assert.ok(f.writes.every(write => write.deviceId === 0));
  const custom = new OpenRgbProvider({ port: f.port, timeoutMs: 120, deviceNames: ['custom KEYBOARD'] });
  t.after(() => custom.close());
  assert.deepEqual(await custom.show(BAR), ['Custom keyboard']);
  await f.until(() => f.writes.length === 24);
  assert.ok(f.writes.every(write => write.deviceId < 2));
});

test('controller off/on crea un proveedor nuevo y vuelve a mostrar/restaurar la cuota', async t => {
  const { QuotaController } = await import('../src/controller.mjs');
  const device = keyboard();
  const original = structuredClone(device);
  const f = await fixture(t, [device]);
  const controller = new QuotaController({
    config: { pollIntervalMs: 60000, focusOnly: false },
    providerFactory: () => new OpenRgbProvider({ port: f.port, timeoutMs: 120 }),
    readQuota: async () => ({ remainingPercent: 45 }),
    lock: async () => async () => {},
  });
  t.after(() => controller.stop());
  await controller.start();
  await controller.refresh();
  await f.until(() => f.writes.length === 12);
  await controller.stop();
  await f.until(() => f.writes.length === 24);
  assert.deepEqual(device, original);
  await controller.start();
  await controller.refresh();
  await f.until(() => f.writes.length === 36);
  assertFunctionColors(device, BAR);
  await controller.stop();
  await f.until(() => f.writes.length === 48);
  assert.deepEqual(device, original);
});

test('rejects invalid colors before connecting or writing', async t => {
  const f = await fixture(t);
  for (const colors of [null, [], Array(12), Array(12).fill({ red: 256, green: 0, blue: 0 }), Array(12).fill({ red: 0, green: NaN, blue: 0 }), Array(12).fill({ red: 0, green: 0, blue: 0.5 })]) {
    await assert.rejects(f.provider.show(colors), TypeError);
  }
  assert.equal(f.connections, 0);
  assert.equal(f.writes.length, 0);
});

test('rejects non-Direct or incomplete target before any keyboard is written', async t => {
  const bad = keyboard(NAMES[1], { activeMode: 1 });
  const f = await fixture(t, [keyboard(), bad]);
  await assert.rejects(f.provider.show(BAR), error => /Direct/.test(error.message) && error.retryable !== true);
  assert.equal(f.writes.length, 0);
  bad.activeMode = 0;
  bad.leds[1] = 'Key: Unnamed';
  await assert.rejects(f.provider.show(BAR), error => /F1–F12/.test(error.message) && error.retryable !== true);
  assert.equal(f.writes.length, 0);
  bad.leds[1] = 'Key: F1';
  await assert.rejects(f.provider.show(BAR), /ambiguous F1/);
  assert.equal(f.writes.length, 0);
});

test('external mode changes are not overridden and originals remain restorable', async t => {
  const device = keyboard();
  const original = structuredClone(device.colors);
  const f = await fixture(t, [device]);
  await f.provider.show(BAR);
  await f.until(() => f.writes.length === 12);
  device.activeMode = 1;
  await assert.rejects(f.provider.show(BAR), /Direct/);
  await assert.rejects(f.provider.restore(), /Direct/);
  assert.equal(f.writes.length, 12);
  device.activeMode = 0;
  await f.provider.restore();
  await f.until(() => f.writes.length === 24);
  assert.deepEqual(device.colors, original);
});

test('rediscovery follows IDs and never restores a replacement sharing an old ID', async t => {
  const original = keyboard();
  const colors = structuredClone(original.colors);
  const replacement = keyboard(NAMES[0], { serial: 'replacement', location: 'usb:replacement' });
  const f = await fixture(t, [original]);
  await f.provider.show(BAR);
  await f.until(() => f.writes.length === 12);
  f.devices = [replacement, original];
  await f.provider.restore();
  await f.until(() => f.writes.length === 24);
  assert.ok(f.writes.slice(12).every(write => write.deviceId === 1));
  assert.deepEqual(original.colors, colors);
  assert.deepEqual(replacement.colors, keyboard().colors);
  await f.provider.show(BAR);
  await f.until(() => f.writes.length === 48);
  f.devices = [keyboard(NAMES[0], { serial: 'another', location: 'usb:another' })];
  assert.deepEqual(await f.provider.restore(), []);
  assert.equal(f.writes.length, 48);
});

test('missing devices produce no writes and later hotplug is discovered', async t => {
  const f = await fixture(t, []);
  assert.deepEqual(await f.provider.show(BAR), []);
  f.devices = [keyboard(NAMES[1])];
  assert.deepEqual(await f.provider.show(BAR), [NAMES[1]]);
  await f.until(() => f.writes.length === 12);
  f.devices = [];
  assert.deepEqual(await f.provider.restore(), []);
  assert.equal(f.writes.length, 12);
});

test('identity or mode changed during discovery is rejected before writes', async t => {
  const f = await fixture(t);
  let requests = 0;
  f.behavior = ({ command }) => {
    if (command === 1 && ++requests === 2) f.devices[0].serial = 'replaced-between-requests';
  };
  await assert.rejects(f.provider.show(BAR), /device changed/);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(await f.provider.restore(), []);
});

test('request timeout destroys the socket, discards stale snapshots, and allows reconnect', async t => {
  const f = await fixture(t);
  await f.provider.show(BAR);
  await f.until(() => f.writes.length === 12);
  f.behavior = ({ command }) => command === 0 ? 'ignore' : undefined;
  await assert.rejects(f.provider.show(BAR), { retryable: true, code: 'OPENRGB_TIMEOUT' });
  await f.until(() => f.sockets.size === 0);
  assert.deepEqual(await f.provider.restore(), []);
  f.behavior = undefined;
  assert.deepEqual(await f.provider.show(BAR), [NAMES[0]]);
  await f.until(() => f.writes.length === 24);
  assert.equal(f.connections, 2);
});

test('protocol handshake timeout and peer disconnect can both reconnect without leaked sockets', async t => {
  const f = await fixture(t);
  f.behavior = ({ command }) => command === 40 ? 'ignore' : undefined;
  await assert.rejects(f.provider.show(BAR), { retryable: true, code: 'OPENRGB_TIMEOUT' });
  await f.until(() => f.sockets.size === 0);
  f.behavior = ({ command }) => command === 0 ? 'disconnect' : undefined;
  await assert.rejects(f.provider.show(BAR), { retryable: true, code: 'OPENRGB_DISCONNECTED' });
  await f.until(() => f.sockets.size === 0);
  f.behavior = undefined;
  await f.provider.show(BAR);
  await f.until(() => f.writes.length === 12);
  assert.equal(f.connections, 3);
});

test('refused TCP connections are retryable but invalid options are not', async t => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const provider = new OpenRgbProvider({ port, timeoutMs: 120 });
  t.after(() => provider.close());
  await assert.rejects(provider.probe(), error => {
    assert.equal(error.retryable, true);
    assert.equal(error.code, 'OPENRGB_CONNECTION_FAILED');
    assert.equal(error.cause.code, 'ECONNREFUSED');
    return true;
  });
  assert.throws(() => new OpenRgbProvider({ port: 0 }), error => error instanceof TypeError && error.retryable !== true);
});

test('ambiguous or unavailable physical identity is rejected without writes', async t => {
  const f = await fixture(t, [keyboard(), keyboard()]);
  await assert.rejects(f.provider.show(BAR), /ambiguous OpenRGB device identity/);
  assert.equal(f.writes.length, 0);
  f.devices = [keyboard(NAMES[0], { serial: '', location: '' })];
  await assert.rejects(f.provider.show(BAR), /serial or location/);
  assert.equal(f.writes.length, 0);
});

test('close interrupts a pending request immediately and permanently closes the provider', async t => {
  const f = await fixture(t);
  f.behavior = ({ command }) => command === 0 ? 'ignore' : undefined;
  const showing = f.provider.show(BAR);
  const rejected = assert.rejects(showing, /closed/);
  await f.until(() => f.packets.some(({ command }) => command === 0));
  await f.provider.close();
  await rejected;
  await f.until(() => f.sockets.size === 0);
  assert.deepEqual(await f.provider.restore(), []);
  await assert.rejects(f.provider.show(BAR), error => /closed/.test(error.message) && error.retryable !== true);
  await assert.rejects(f.provider.probe(), error => /closed/.test(error.message) && error.retryable !== true);
  await f.provider.close();
  assert.equal(f.connections, 1);
});
