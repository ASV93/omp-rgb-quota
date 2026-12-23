import { createRequire } from 'node:module';
import { normalizeName, selectedName, transientError, validateColors } from './provider-utils.mjs';

const require = createRequire(import.meta.url);
const CONNECTED = 6;
const TIMEOUT = 3;
const REFUSED = 4;
const defaultNames = ['Corsair K60 RGB Pro'];
const absent = reason => ({ available: false, devices: [], reason });

async function loadOfficialSdk() {
  try {
    require.resolve('cue-sdk/package.json');
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return null;
    throw new Error('No se pudo localizar el SDK oficial de iCUE.');
  }
  try {
    return require('cue-sdk');
  } catch {
    throw new Error('El SDK oficial de iCUE está instalado pero no se puede cargar. Repara cue-sdk y sus DLL compatibles con Windows.');
  }
}

export class IcueProvider {
  constructor({ deviceNames = [], nativeTimeoutMs = 1500, loadSdk = loadOfficialSdk, platform = process.platform } = {}) {
    this.capabilities = Object.freeze({ replacesBackground: false });
    this.names = deviceNames.length ? [...deviceNames] : defaultNames;
    this.timeout = nativeTimeoutMs;
    this.loadSdk = loadSdk;
    this.platform = platform;
    this.sdk = null;
    this.state = 0;
    this.sessionOpen = false;
    this.closed = false;
    this.connecting = null;
    this.pendingState = null;
    this.callback = null;
    this.priorityReady = false;
    this.touched = new Set();
  }

  _call(method, ...args) {
    let result;
    try {
      result = this.sdk[method](...args);
    } catch (error) {
      const failure = new Error(`iCUE: fallo del SDK al ejecutar ${method}.`, { cause: error });
      if (error?.code !== undefined) failure.code = error.code;
      if (error?.retryable !== undefined) failure.retryable = error.retryable;
      throw failure;
    }
    if (!result || !Number.isInteger(result.error)) throw new Error('iCUE: respuesta no válida del SDK oficial.');
    if (result.error !== 0) {
      const details = {
        1: 'La sesión de iCUE no está conectada; comprueba Software/Game Integrations.',
        2: 'iCUE denegó el control de iluminación; otra aplicación puede tener control exclusivo.',
        3: 'El protocolo del SDK no es compatible con esta versión de iCUE; actualiza iCUE.',
        4: 'El SDK de iCUE rechazó los argumentos de la operación.',
        5: 'El SDK de iCUE rechazó la operación solicitada.',
        6: 'El dispositivo iCUE se ha desconectado.',
        7: 'iCUE denegó el permiso; activa Software/Game Integrations en iCUE.',
      };
      const message = details[result.error] ?? 'iCUE: error desconocido del SDK oficial.';
      if (result.error === 1) throw transientError(message, 'ICUE_NOT_CONNECTED');
      if (result.error === 6) throw transientError(message, 'ICUE_DEVICE_NOT_FOUND');
      throw new Error(message);
    }
    return result.data;
  }

  _stateError() {
    if (this.state === TIMEOUT) return transientError('iCUE no confirmó la conexión dentro del plazo del SDK.', 'ICUE_CONNECTION_TIMEOUT');
    if (this.state === 5) return transientError('Se perdió la conexión con iCUE.', 'ICUE_CONNECTION_LOST');
    return new Error(this.state === REFUSED
      ? 'iCUE rechazó la conexión. Activa Software/Game Integrations en los ajustes de iCUE y permite esta aplicación.'
      : 'Se perdió la conexión con iCUE o el SDK no confirmó una sesión válida.');
  }

  _assertConnected() {
    if (this.state !== CONNECTED || !this.sessionOpen) throw this._stateError();
  }

  _disconnect() {
    if (!this.sessionOpen) return;
    this.sessionOpen = false;
    this.state = 0;
    this.priorityReady = false;
    this.touched.clear();
    try {
      this._call('CorsairDisconnect');
    } finally {
      // The addon owns a referenced ThreadSafeFunction, released only by Disconnect.
      this.callback = null;
    }
  }

  async _connect() {
    let timer;
    const terminalState = new Promise((resolve, reject) => {
      this.pendingState = state => {
        if (state === CONNECTED || state === TIMEOUT) resolve(state);
        else if (state === REFUSED || state === 1 || state === 5) reject(this._stateError());
      };
      timer = setTimeout(() => reject(transientError('iCUE no confirmó la conexión dentro del plazo del SDK.', 'ICUE_CONNECTION_TIMEOUT')), this.timeout);
    });
    // Connect can fail before the state promise is awaited.
    terminalState.catch(() => {});
    const callback = event => {
      if (this.callback !== callback) return;
      const state = event?.data?.state;
      if (!Number.isInteger(state)) return;
      if (state !== CONNECTED) {
        this.priorityReady = false;
        this.touched.clear();
      }
      this.state = state;
      this.pendingState?.(state);
    };
    this.callback = callback;
    try {
      this._call('CorsairConnect', this.callback);
      this.sessionOpen = true;
      const state = await terminalState;
      if (this.closed) {
        this._disconnect();
        throw new Error('El proveedor iCUE está cerrado.');
      }
      if (state === TIMEOUT) {
        this._disconnect();
        return false;
      }
      this._assertConnected();
      return true;
    } catch (error) {
      try { this._disconnect(); } catch { /* Preserve the connection failure and its retry classification. */ }
      throw error;
    } finally {
      clearTimeout(timer);
      this.pendingState = null;
      if (!this.sessionOpen) this.callback = null;
    }
  }

  _devices() {
    this._assertConnected();
    const devices = this._call('CorsairGetDevices', { deviceTypeMask: this.sdk.CorsairDeviceType.CDT_Keyboard });
    if (!Array.isArray(devices)) throw new Error('iCUE devolvió una lista de dispositivos no válida.');
    return devices.filter(device => device.type === this.sdk.CorsairDeviceType.CDT_Keyboard)
      .map(device => ({ id: device.id, name: device.model }));
  }

  _targets() {
    return this._devices().filter(device => typeof device.name === 'string'
      && normalizeName(device.name) && selectedName(device.name, this.names));
  }

  _leds() {
    const leds = Array.from({ length: 12 }, (_, index) => this.sdk.CorsairLedId_Keyboard?.[`CLK_F${index + 1}`]);
    if (!leds.every(Number.isInteger) || new Set(leds).size !== 12) throw new Error('El SDK de iCUE no define correctamente F1–F12.');
    return leds;
  }

  _validatePositions(device, leds) {
    this._assertConnected();
    const positions = this._call('CorsairGetLedPositions', device.id);
    if (!Array.isArray(positions) || !leds.every(id => positions.some(position => position.id === id))) {
      throw new Error('El teclado iCUE seleccionado no ofrece las doce teclas F1–F12 direccionables.');
    }
  }

  async probe() {
    if (this.closed) throw new Error('El proveedor iCUE está cerrado.');
    if (this.platform !== 'win32') return absent('El proveedor nativo de iCUE requiere Windows.');
    if (!this.sdk) {
      try {
        this.sdk = await this.loadSdk();
      } catch (error) {
        if (this.loadSdk === loadOfficialSdk) throw error;
        throw new Error('No se pudo cargar el SDK oficial de iCUE.');
      }
      if (!this.sdk) return absent('El SDK oficial cue-sdk no está instalado.');
    }
    if (this.closed) throw new Error('El proveedor iCUE está cerrado.');
    if (!this.sessionOpen && !this.connecting) {
      this.connecting = this._connect().finally(() => { this.connecting = null; });
    }
    if (this.connecting && !await this.connecting) {
      return { ...absent('iCUE no está disponible: el servicio no respondió (CSS_Timeout).'), retryable: true, code: 'ICUE_CONNECTION_TIMEOUT' };
    }
    this._assertConnected();
    return { available: true, devices: this._targets() };
  }

  async show(colors12) {
    const colors = validateColors(colors12);
    const status = await this.probe();
    if (!status.available) {
      if (status.retryable) throw transientError(status.reason, status.code);
      throw new Error(status.reason);
    }
    const devices = status.devices;
    if (!devices.length) return [];
    const leds = this._leds();
    // Validate every target before changing any keyboard.
    for (const device of devices) this._validatePositions(device, leds);
    this._assertConnected();
    if (!this.priorityReady) {
      this._call('CorsairSetLayerPriority', 128);
      this.priorityReady = true;
    }
    const values = colors.map((color, index) => ({ id: leds[index], r: color.red, g: color.green, b: color.blue, a: 255 }));
    for (const device of devices) {
      this._assertConnected();
      this._call('CorsairSetLedColors', device.id, values);
      this.touched.add(device.id);
    }
    return devices.map(device => device.name);
  }

  async restore() {
    if (!this.touched.size) return;
    if (!this.sessionOpen || this.state !== CONNECTED) {
      this.touched.clear();
      return;
    }
    const devices = this._devices().filter(device => this.touched.has(device.id));
    const leds = this._leds();
    const transparent = leds.map(id => ({ id, r: 0, g: 0, b: 0, a: 0 }));
    for (const device of devices) {
      this._validatePositions(device, leds);
      this._assertConnected();
      this._call('CorsairSetLedColors', device.id, transparent);
      this.touched.delete(device.id);
    }
    this.touched.clear();
  }

  async close() {
    this.closed = true;
    if (this.connecting) {
      this.pendingState?.(1);
      try { await this.connecting; } catch { /* The pending probe receives its connection error. */ }
    }
    this._disconnect();
  }
}
