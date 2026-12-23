import { DEFAULT_BACKGROUND, normalizeName, selectedName, transientError, validateColors } from './provider-utils.mjs';
import { loadNativeSdk } from './chroma-sdk.mjs';
const SUPPORTED = normalizeName('Razer BlackWidow Chroma V2');
const packed = ({ red, green, blue }) => red | (green << 8) | (blue << 16);
const CELLS = 6 * 22;

export class ChromaProvider {
  constructor({ inventory, deviceNames = [], chromaBackground = DEFAULT_BACKGROUND, nativeTimeoutMs = 3000, loadSdk = loadNativeSdk, platform = process.platform } = {}) {
    this.capabilities = Object.freeze({ replacesBackground: true });
    this.inventory = inventory;
    this.names = deviceNames;
    this.background = chromaBackground === null ? null : validateColors(Array(12).fill(chromaBackground))[0];
    this.loadSdk = loadSdk;
    this.platform = platform;
    this.timeout = nativeTimeoutMs;
    this.sdk = null;
    this.initialized = false;
    this.closed = false;
    this.generation = 0;
    this.queue = Promise.resolve();
  }

  enqueue(operation) {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }

  assertOpen(generation) {
    if (this.closed || generation !== this.generation) throw Object.assign(new Error('La operación Chroma fue cancelada o el proveedor está cerrado.'), { code: 'RGB_CANCELLED' });
  }

  async devices() {
    if (typeof this.inventory !== 'function') throw new Error('Chroma necesita inventario de teclados para limitar su broadcast.');
    const keyboards = (await this.inventory()).filter(device => device.vendor === 'razer');
    const targets = keyboards.filter(device => selectedName(device.name, this.names)
      && (this.names.length > 0 || normalizeName(device.name) === SUPPORTED));
    if (targets.some(device => normalizeName(device.name) !== SUPPORTED)) throw new Error('El mapa Chroma solo admite Razer BlackWidow Chroma V2.');
    if (targets.length && keyboards.length !== 1) throw new Error('Chroma emite a todos los teclados Razer: desconecta los demás teclados antes de continuar.');
    return targets.map(({ id, name }) => ({ id, name }));
  }

  async inspect(generation) {
    this.assertOpen(generation);
    if (this.platform !== 'win32') return { available: false, devices: [], reason: 'Chroma nativo requiere Windows x64.' };
    const devices = await this.devices();
    this.assertOpen(generation);
    if (!devices.length) return { available: true, devices: [], transport: 'native-dll' };
    if (!this.sdk) this.sdk = await this.loadSdk();
    this.assertOpen(generation);
    return this.sdk ? { available: true, devices, transport: 'native-dll' }
      : { available: false, devices: [], reason: 'No se encuentra la DLL oficial de Chroma SDK para Windows x64.' };
  }

  probe() {
    const generation = this.generation;
    return this.enqueue(() => this.inspect(generation));
  }

  check(result, operation) {
    if (result !== 0) {
      const permission = [5, 4309].includes(result) ? ' Activa Chroma Apps y permite OMP en Synapse.' : '';
      const message = `Chroma rechazó ${operation}: código ${result}.${permission}`;
      const transientCodes = {
        21: 'CHROMA_NOT_READY',
        170: 'CHROMA_BUSY',
        1062: 'CHROMA_SERVICE_NOT_ACTIVE',
        1167: 'CHROMA_DEVICE_NOT_CONNECTED',
        1460: 'CHROMA_TIMEOUT',
      };
      if (Object.hasOwn(transientCodes, result)) throw transientError(message, transientCodes[result]);
      throw new Error(message);
    }
  }

  release() {
    if (!this.initialized) return;
    this.check(this.sdk.uninit(), 'UnInit');
    this.initialized = false;
  }

  async show(colors) {
    const copy = validateColors(colors);
    const generation = this.generation;
    return this.enqueue(async () => {
      this.assertOpen(generation);
      if (!this.background) throw new Error('Configura chromaBackground explícitamente antes de sustituir el fondo de Synapse.');
      try {
        const status = await this.inspect(generation);
        this.assertOpen(generation);
        if (!status.available) throw new Error(status.reason);
        if (!status.devices.length) { this.release(); return []; }
        if (this.invalidated) { this.release(); this.invalidated = false; }
        if (!this.initialized) { this.check(this.sdk.init(), 'Init'); this.initialized = true; }
        await this.sdk.waitReady(this.timeout);
        this.assertOpen(generation);
        // CUSTOM_KEY_EFFECT_TYPE: COLORREF Color[6][22], Key[6][22], LE.
        const parameters = Buffer.alloc(CELLS * 4 * 2);
        for (let index = 0; index < CELLS; index++) parameters.writeUInt32LE(packed(this.background), index * 4);
        for (let key = 0; key < 12; key++) parameters.writeUInt32LE(0x01000000 | packed(copy[key]), (CELLS + key + 3) * 4);
        // CHROMA_CUSTOM_KEY=8. A null effectId applies immediately, without a stored effect.
        this.check(this.sdk.createKeyboardEffect(8, parameters, null), 'CreateKeyboardEffect');
        return status.devices.map(device => device.name);
      } catch (error) {
        try { this.release(); } catch { error.message += ' No se pudo devolver el control a Synapse.'; }
        throw error;
      }
    });
  }

  cancelPending() {
    this.generation++;
    this.invalidated = true;
    this.sdk?.cancelWait?.();
  }

  restore() {
    this.cancelPending();
    return this.enqueue(() => this.release());
  }

  close() {
    this.closed = true;
    this.cancelPending();
    return this.enqueue(() => {
      try { this.release(); }
      finally { this.sdk?.unload?.(); this.sdk = null; }
    });
  }
}
