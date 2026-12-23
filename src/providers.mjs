import { OpenRgbProvider } from './rgb.mjs';
import { ChromaProvider } from './chroma.mjs';
import { IcueProvider } from './icue.mjs';
import { createEnvironmentProbe } from './environment.mjs';
import { selectedName, validateColors } from './provider-utils.mjs';

function unavailable(status, kind) {
  const error = new Error(status.reason || `El SDK ${kind} no está disponible.`);
  if (status.retryable === true) Object.assign(error, { retryable: true, code: status.code });
  return error;
}

export class RgbProvider {
  constructor(config = {}, { environment = createEnvironmentProbe(), chroma, icue, openrgb } = {}) {
    this.config = config;
    this.environment = environment;
    this.chroma = chroma || new ChromaProvider({ ...config, inventory: async () => (await environment()).keyboards });
    this.icue = icue || new IcueProvider(config);
    this.createOpenRgb = openrgb || (options => new OpenRgbProvider(options));
    this.active = new Set();
    this.focusPaused = false;
    this.queue = Promise.resolve();
  }

  serialize(operation) {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }

  requiresFocus(provider) {
    return this.config.focusOnly === true || (this.config.focusOnly !== false && provider.capabilities.replacesBackground);
  }

  show(colors, { focused = true } = {}) {
    const copy = validateColors(colors);
    return this.serialize(async () => {
      try {
        const plans = await this.plans(focused);
        const chosen = new Set(plans.map(plan => plan.provider));
        for (const previous of this.active) {
          if (!chosen.has(previous)) { await previous.restore(); this.active.delete(previous); }
        }
        const names = [];
        for (const { provider } of plans) {
          this.active.add(provider);
          names.push(...await provider.show(copy));
        }
        return names;
      } catch (error) {
        try { await this.restoreActive(); }
        catch { throw new Error(`${error.message} No se pudo liberar alguna capa RGB.`); }
        throw error;
      }
    });
  }

  async plans(focused) {
    this.focusPaused = false;
    const mode = this.config.provider || 'auto';
    if (mode === 'chroma' || mode === 'icue') {
      const provider = this[mode];
      if (!focused && this.requiresFocus(provider)) { this.focusPaused = true; return []; }
      const status = await provider.probe();
      if (!status.available) throw unavailable(status, mode);
      return status.devices.length ? [{ provider }] : [];
    }
    if (mode === 'openrgb') {
      if (!focused && this.config.focusOnly === true) { this.focusPaused = true; return []; }
      return [{ provider: await this.openRgb(this.config.deviceNames || []) }];
    }
    const environment = await this.environment();
    const plans = [];
    let paused = false;
    const names = this.config.deviceNames?.length ? this.config.deviceNames : ['Razer BlackWidow Chroma V2', 'Corsair K60 RGB Pro'];
    const fallback = new Set(names);
    const removeNames = devices => {
      for (const device of devices) for (const name of fallback) if (selectedName(device.name, [name])) fallback.delete(name);
    };
    for (const [kind, vendor] of [['chroma', 'razer'], ['icue', 'corsair']]) {
      const targets = environment.keyboards.filter(device => device.vendor === vendor && selectedName(device.name, names));
      if (targets.length === 0 || !environment.apps[kind]) continue;
      const provider = this[kind];
      // Do not initialize a full-keyboard integration just to pause it again.
      if (!focused && this.requiresFocus(provider)) { paused = true; removeNames(targets); continue; }
      const status = await provider.probe();
      if (status.available && status.devices.length) {
        plans.push({ provider });
        removeNames(status.devices);
      } else if (environment.apps[kind]) {
        throw unavailable(status, kind);
      }
    }
    const wanted = [...fallback].filter(name => {
      const physical = environment.keyboards.filter(device => selectedName(device.name, [name]));
      if (physical.some(device => (device.vendor === 'razer' && environment.apps.chroma) || (device.vendor === 'corsair' && environment.apps.icue))) {
        throw new Error('Un teclado seleccionado sigue bajo control del fabricante; no se abrirá OpenRGB para controlarlo simultáneamente.');
      }
      return physical.length > 0 || !/razer|corsair/i.test(name);
    });
    if (wanted.length) {
      if (!focused && this.config.focusOnly === true) paused = true;
      else plans.push({ provider: await this.openRgb(wanted) });
    }
    this.focusPaused = paused && plans.length === 0;
    return plans;
  }

  async openRgb(names) {
    const key = JSON.stringify(names.slice().sort());
    if (this.fallbackNames !== key) {
      if (this.fallback) {
        await this.fallback.restore();
        this.active.delete(this.fallback);
        await this.fallback.close();
      }
      this.fallback = this.createOpenRgb({ ...this.config, deviceNames: names });
      this.fallbackNames = key;
    }
    return this.fallback;
  }

  async restoreActive() {
    const providers = [...this.active];
    const settled = await Promise.allSettled(providers.map(provider => provider.restore()));
    settled.forEach((result, index) => { if (result.status === 'fulfilled') this.active.delete(providers[index]); });
    const failure = settled.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  cancelPending() {
    this.chroma.cancelPending?.();
    this.icue.cancelPending?.();
  }

  restore() { return this.serialize(() => this.restoreActive()); }

  close() {
    return this.serialize(async () => {
      try { await this.restoreActive(); }
      finally {
        const results = await Promise.allSettled([this.chroma, this.icue, this.fallback].filter(Boolean).map(provider => provider.close()));
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
      }
    });
  }
}
