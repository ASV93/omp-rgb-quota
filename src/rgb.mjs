import openrgb from 'openrgb-sdk';
import { transientError, validateColors } from './provider-utils.mjs';

const { Client } = openrgb;
const DEFAULT_NAMES = ['Razer BlackWidow Chroma V2', 'Corsair K60 RGB Pro'];
const copyColor = ({ red, green, blue }) => ({ red, green, blue });
const CAPABILITIES = Object.freeze({ replacesBackground: false });
const CONNECTION_ERRORS = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ENOTFOUND',
  'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EAI_AGAIN',
]);

function connectionError(error) {
  const code = error?.code === 'ETIMEDOUT' ? 'OPENRGB_TIMEOUT'
    : CONNECTION_ERRORS.has(error?.code) ? 'OPENRGB_CONNECTION_FAILED' : undefined;
  return code ? Object.assign(transientError(error.message, code), { cause: error }) : error;
}

const isDirect = mode => mode?.name.trim().toLowerCase() === 'direct';


const identity = device => JSON.stringify([
  device.name.toLowerCase(), device.serial ?? '', device.location ?? '',
]);


function functionKeyLayout(device) {
  // Physical LED IDs are array offsets, not the SDK LED's controller-specific value.
  const indices = Array(12);
  for (let index = 0; index < device.leds.length; index++) {
    const match = /^(?:Key:\s*)?F([1-9]|1[0-2])$/i.exec(device.leds[index].name.trim());
    if (!match) continue;
    const key = Number(match[1]) - 1;
    if (indices[key] !== undefined) return { problem: `ambiguous F${key + 1} LED` };
    indices[key] = index;
  }
  for (let key = 0; key < 12; key++) {
    if (indices[key] === undefined || !device.colors[indices[key]]) {
      return { problem: 'complete F1–F12 LEDs and original colors are required' };
    }
  }
  return { indices };
}

function functionKeys(device) {
  if (device.type !== 5) throw new Error(`${device.name}: device is no longer a keyboard`);
  if (!isDirect(device.modes[device.activeMode])) {
    throw new Error(`${device.name}: select the existing Direct mode in OpenRGB first`);
  }
  const layout = functionKeyLayout(device);
  if (layout.problem) throw new Error(`${device.name}: ${layout.problem}`);
  if (!device.serial && !device.location) {
    throw new Error(`${device.name}: serial or location is required for safe restoration`);
  }
  return layout.indices;
}

export class OpenRgbProvider {
  #host;
  #port;
  #names;
  #timeout;
  #session;
  #snapshots = new Map();
  #queue = Promise.resolve();
  #closed = false;

  constructor({ host = '127.0.0.1', port = 6742, deviceNames = [], timeoutMs = 1500 } = {}) {
    if (typeof host !== 'string' || !host.trim()
      || !Number.isInteger(port) || port < 1 || port > 65535
      || !Number.isInteger(timeoutMs) || timeoutMs < 1
      || !Array.isArray(deviceNames)
      || deviceNames.some(name => typeof name !== 'string' || !name.trim())) {
      throw new TypeError('Invalid OpenRGB connection options');
    }
    this.#host = host;
    this.#port = port;
    this.#timeout = timeoutMs;
    this.#names = new Set((deviceNames.length ? deviceNames : DEFAULT_NAMES).map(name => name.trim().toLowerCase()));
  }

  get capabilities() {
    return CAPABILITIES;
  }

  async probe() {
    return this.#serialize(async () => {
      if (this.#closed) throw new Error('OpenRGB provider is closed');
      const session = await this.#connect();
      const devices = await this.#discover(session);
      return {
        available: true,
        devices: devices.filter(device => this.#target(device)).map(device => {
          const directModeActive = isDirect(device.modes[device.activeMode]);
          const individuallyAddressable = directModeActive && !functionKeyLayout(device).problem;
          return {
            id: device.deviceId,
            name: device.name,
            capabilities: {
              functionKeysIndividuallyAddressable: individuallyAddressable,
              directModeAvailable: device.modes.some(isDirect),
              directModeActive,
              // Only describes static colors in OpenRGB's existing Direct mode,
              // not compositing with vendor software or concurrent animations.
              preservesOtherStaticColors: individuallyAddressable && Boolean(device.serial || device.location),
            },
          };
        }),
      };
    });
  }

  async show(colors12) {
    const colors = validateColors(colors12);
    return this.#serialize(async () => {
      if (this.#closed) throw new Error('OpenRGB provider is closed');
      const session = await this.#connect();
      const devices = await this.#discover(session);
      // Validate every target before changing any keyboard.
      const plans = devices.filter(device => this.#target(device)).map(device => ({
        device, key: identity(device), indices: functionKeys(device),
      }));
      for (const { device, key, indices } of plans) {
        if (!this.#snapshots.has(key)) {
          this.#snapshots.set(key, indices.map(index => copyColor(device.colors[index])));
        }
      }
      for (const { device, indices } of plans) await this.#write(session, device, indices, colors);
      return plans.map(({ device }) => device.name);
    });
  }

  async restore() {
    return this.#serialize(async () => {
      // Never reconnect to restore a snapshot from a previous connection.
      const session = this.#session;
      if (!session || !this.#snapshots.size) return [];
      const devices = await this.#discover(session);
      const plans = devices.filter(device => this.#snapshots.has(identity(device))).map(device => ({
        device, key: identity(device), indices: functionKeys(device),
      }));
      for (const { device, key, indices } of plans) {
        await this.#write(session, device, indices, this.#snapshots.get(key));
        this.#snapshots.delete(key);
      }
      return plans.map(({ device }) => device.name);
    });
  }

  async close() {
    this.#closed = true;
    if (this.#session) this.#dispose(this.#session, new Error('OpenRGB provider is closed'));
    await this.#queue;
  }

  #serialize(operation) {
    const result = this.#queue.then(operation);
    this.#queue = result.catch(() => {});
    return result;
  }

  #target(device) {
    return device.type === 5 && this.#names.has(device.name.toLowerCase());
  }

  #dispose(session, error) {
    if (!session.disposed) {
      session.disposed = true;
      session.reject(error);
      if (this.#session === session) {
        this.#session = undefined;
        this.#snapshots.clear();
      }
    }
    // SDK 0.6 disconnect() only ends connected sockets: it neither destroys a
    // timed-out connecting socket nor rejects outstanding request resolvers.
    const { client } = session;
    client.isConnected = false;
    client.resolver.length = 0;
    client.socket?.removeAllListeners('readable');
    client.socket?.destroy();
  }

  async #request(session, operation) {
    if (session.disposed) throw transientError('OpenRGB connection is closed', 'OPENRGB_DISCONNECTED');
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(operation),
        session.failed,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(transientError('OpenRGB request timed out', 'OPENRGB_TIMEOUT')), this.#timeout);
        }),
      ]);
    } catch (error) {
      const failure = connectionError(error);
      this.#dispose(session, failure);
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }

  async #connect() {
    if (this.#session) return this.#session;
    const client = new Client('omp-rgb-quota', this.#port, this.#host);
    const session = { client, disposed: false };
    session.failed = new Promise((_, reject) => { session.reject = reject; });
    // Errors can arrive while no request is waiting.
    session.failed.catch(() => {});
    client.on('error', error => this.#dispose(session, connectionError(error)));
    client.on('disconnect', () => this.#dispose(session, transientError('OpenRGB disconnected', 'OPENRGB_DISCONNECTED')));
    this.#session = session;
    await this.#request(session, async () => {
      try {
        await client.connect(this.#timeout);
      } catch (error) {
        // SDK 0.6 uses a bare Error("timeout") for its TCP connection deadline.
        if (error.message === 'timeout') throw transientError('OpenRGB connection timed out', 'OPENRGB_TIMEOUT');
        throw error;
      } finally {
        // connect() can finish after our deadline; never let it resurrect a session.
        if (session.disposed) this.#dispose(session, new Error('OpenRGB connection expired'));
      }
    });
    return session;
  }

  async #discover(session) {
    const devices = await this.#request(session, () => session.client.getAllControllerData());
    const seen = new Set();
    for (const device of devices) {
      if (!this.#target(device) && !this.#snapshots.has(identity(device))) continue;
      const key = identity(device);
      if (seen.has(key)) throw new Error(`${device.name}: ambiguous OpenRGB device identity`);
      seen.add(key);
    }
    // A disconnected device has lost its snapshot, even if an identical model returns.
    for (const key of this.#snapshots.keys()) {
      if (!seen.has(key)) this.#snapshots.delete(key);
    }
    return devices;
  }

  async #write(session, device, indices, colors) {
    // Recheck identity/mode after discovery so an ID reassigned during enumeration
    // is never knowingly used to write to a different device.
    const current = await this.#request(session, () => session.client.getControllerData(device.deviceId));
    if (identity(current) !== identity(device)) throw new Error('OpenRGB device changed during discovery');
    const currentIndices = functionKeys(current);
    if (currentIndices.some((index, key) => index !== indices[key])) {
      throw new Error('OpenRGB LED layout changed during discovery');
    }
    await this.#request(session, () => new Promise((resolve, reject) => {
      for (let key = 0; key < 12; key++) {
        session.client.updateSingleLed(device.deviceId, indices[key], colors[key]);
      }
      // Single-LED packets have no response. Wait for writes to leave the socket,
      // not for an acknowledgement the protocol does not provide.
      session.client.socket.write(Buffer.alloc(0), error => error ? reject(error) : resolve());
    }));
  }
}
