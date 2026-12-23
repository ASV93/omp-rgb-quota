import { createServer } from 'node:net';
import { barColors } from './quota.mjs';
import { watchFocus } from './focus.mjs';

export function acquireLock(port) {
  return new Promise((resolve, reject) => {
    const server = createServer(socket => socket.destroy());
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.removeListener('error', reject);
      server.on('error', () => {});
      server.unref();
      resolve(() => new Promise(done => server.close(done)));
    });
  });
}

export class QuotaController {
  constructor({ config, providerFactory, readQuota, notify = () => {}, lock = acquireLock, focusWatch = watchFocus, retryDelayMs = 1000 }) {
    Object.assign(this, { config, providerFactory, readQuota, notify, lock, focusWatch, retryDelayMs });
    this.focusMode = config.focusOnly ?? 'auto';
    this.enabled = false;
    this.focused = this.focusMode === false;
    this.status = 'Detenido';
    this.lightQueue = Promise.resolve();
    this.recoveryCount = 0;
    this.recoveryBlocked = false;
  }

  canRun() { return this.focusMode !== true || this.focused; }

  resetRecovery() {
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.recoveryCount = 0;
    this.recoveryBlocked = false;
  }

  async start() {
    if (this.stopping) await this.stopping;
    if (this.enabled) return;
    this.abort = new AbortController();
    this.focused = this.focusMode === false;
    this.waitingForFocus = false;
    this.resetRecovery();
    this.enabled = true;
    this.status = this.canRun() ? 'Consultando cuota' : 'Esperando el foco de OMP';
    try {
      if (this.focusMode !== false) {
        this.stopFocus = this.focusWatch(focused => this.setFocused(focused), {
          onError: message => { if (this.enabled) this.notify(message, 'warning'); },
        });
      }
      if (this.canRun()) void this.refresh({ automatic: true });
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  setFocused(focused) {
    if (!this.enabled) return;
    const gained = focused && !this.focused;
    this.focused = focused;
    if (gained) { this.resetRecovery(); this.waitingForFocus = false; }
    if (!focused) {
      clearTimeout(this.timer);
      clearTimeout(this.retryTimer);
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = undefined;
      this.provider?.cancelPending?.();
      void this.syncLighting();
    } else if (this.freshQuota()) void this.syncLighting();
    else void this.refresh({ automatic: true });
  }

  freshQuota() {
    if (!this.quota) return false;
    const now = Date.now();
    return !(now - this.quota.fetchedAt > this.config.maxAgeMs || this.quota.resetsAt <= now);
  }

  enqueue(operation) {
    const result = this.lightQueue.then(operation);
    this.lightQueue = result.catch(() => {});
    return result;
  }

  scheduleRetry() {
    clearTimeout(this.retryTimer);
    if (!this.enabled || !this.canRun() || this.recoveryBlocked) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.freshQuota()) void this.syncLighting();
      else void this.refresh({ automatic: true });
    }, this.retryDelayMs);
    this.retryTimer.unref?.();
  }

  schedulePoll() {
    clearTimeout(this.timer);
    if (!this.enabled || !this.canRun() || this.retryTimer || this.recoveryTimer || this.recoveryBlocked
      || (this.waitingForFocus && !this.focused)) return;
    this.timer = setTimeout(() => { void this.refresh({ automatic: true }); }, this.config.pollIntervalMs);
    this.timer.unref?.();
  }

  async claim() {
    if (!this.enabled || !this.canRun() || this.recoveryBlocked) return false;
    if (this.releaseLock) return true;
    let release;
    try { release = await this.lock(this.config.lockPort); }
    catch (error) {
      if (error.code !== 'EADDRINUSE') throw new Error('No se pudo reservar el control RGB.');
      this.status = 'Esperando a otra sesión RGB; se reintentará automáticamente';
      this.scheduleRetry();
      return false;
    }
    if (!this.enabled || !this.canRun()) { await release(); return false; }
    this.releaseLock = release;
    try { this.provider = this.providerFactory(); }
    catch (error) { await this.releaseOwnership(); throw error; }
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    return true;
  }

  async releaseOwnership() {
    const provider = this.provider;
    const release = this.releaseLock;
    this.provider = undefined;
    this.releaseLock = undefined;
    clearTimeout(this.timer);
    let failure;
    if (provider) {
      provider.cancelPending?.();
      try { await provider.restore(); } catch (error) { failure = error; }
      try { await provider.close(); } catch (error) { failure ||= error; }
    }
    try { await release?.(); } catch (error) { failure ||= error; }
    if (failure) throw failure;
  }

  async failure(error) {
    let message = error instanceof Error ? error.message : 'Error RGB desconocido';
    let clean = true;
    try { await this.releaseOwnership(); }
    catch { clean = false; message += ' No se pudo devolver el control al proveedor RGB.'; }
    if (!this.enabled) return;
    const limit = this.config.recoveryAttempts ?? 3;
    if (clean && error.retryable === true && this.recoveryCount < limit) {
      const attempt = ++this.recoveryCount;
      const delay = Math.min(30000, (this.config.recoveryDelayMs ?? 1000) * 2 ** (attempt - 1));
      this.status = `Recuperando conexión RGB (${attempt}/${limit}); próximo intento en ${delay} ms`;
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = setTimeout(() => {
        this.recoveryTimer = undefined;
        if (!this.enabled || !this.canRun()) return;
        if (this.freshQuota()) void this.syncLighting();
        else void this.refresh({ automatic: true });
      }, delay);
      this.recoveryTimer.unref?.();
      return;
    }
    this.recoveryBlocked = true;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    if (error.retryable === true) message += ` Recuperación agotada tras ${this.recoveryCount} reintentos; usa /rgb-quota refresh para reanudar.`;
    this.status = message;
    if (message !== this.lastError) this.notify(message, 'warning');
    this.lastError = message;
  }

  syncLighting() {
    return this.enqueue(async () => {
      try {
        if (!this.enabled || !this.canRun() || !this.freshQuota()) {
          await this.releaseOwnership();
          if (this.enabled) this.status = !this.canRun() ? 'En pausa: OMP no tiene el foco' : 'Esperando una cuota vigente';
          return;
        }
        if (this.recoveryBlocked || this.recoveryTimer) return;
        if (!await this.claim()) return;
        const devices = await this.provider.show(barColors(this.quota.remainingPercent), { focused: this.focused });
        if (!this.enabled || !this.canRun() || (!devices.length && this.provider.focusPaused)) {
          this.waitingForFocus = this.enabled && !this.focused;
          await this.releaseOwnership();
          if (this.enabled) this.status = 'En pausa: OMP no tiene el foco';
          return;
        }
        if (!devices.length) throw new Error('No se detecta ningún teclado seleccionado. Ejecuta npm run devices para comprobar los SDK.');
        this.waitingForFocus = false;
        this.resetRecovery();
        this.status = `${Number(this.quota.remainingPercent.toFixed(2))}% restante · ${devices.join(', ')}`;
        this.lastError = undefined;
        if (!this.inFlight) this.schedulePoll();
      } catch (error) {
        if (!this.enabled || !this.canRun() || error.code === 'RGB_CANCELLED') {
          try { await this.releaseOwnership(); } catch (cleanupError) { if (this.enabled) this.notify(cleanupError.message, 'warning'); }
          if (this.enabled) this.status = this.focused ? 'Actualizando iluminación RGB' : 'En pausa: OMP no tiene el foco';
        } else await this.failure(error);
      }
    });
  }

  refresh({ automatic = false } = {}) {
    if (!this.enabled) return Promise.resolve();
    if (!automatic) this.resetRecovery();
    if (this.recoveryBlocked || this.recoveryTimer) return Promise.resolve();
    if (!this.canRun()) return this.syncLighting();
    if (automatic && this.waitingForFocus && !this.focused) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    clearTimeout(this.timer);
    this.inFlight = this.tick().finally(() => {
      this.inFlight = undefined;
      this.schedulePoll();
    });
    return this.inFlight;
  }

  async tick() {
    try {
      if (!await this.enqueue(() => this.claim()) || !this.enabled || !this.canRun()) return;
      const quota = await this.readQuota({ ...this.config, signal: this.abort.signal });
      if (!this.enabled) return;
      this.quota = quota;
      await this.syncLighting();
    } catch (error) {
      if (!this.enabled) return;
      this.quota = undefined;
      await this.enqueue(() => this.failure(error));
    }
  }

  stop() {
    if (this.stopping) return this.stopping;
    this.stopping = this.shutdown().finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  async shutdown() {
    this.enabled = false;
    clearTimeout(this.timer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.abort?.abort();
    this.provider?.cancelPending?.();
    let failure;
    try { await this.stopFocus?.(); } catch (error) { failure = error; }
    this.stopFocus = undefined;
    await this.inFlight;
    await this.lightQueue;
    this.quota = undefined;
    try { await this.enqueue(() => this.releaseOwnership()); } catch (error) { failure ||= error; }
    this.status = failure ? 'Detenido; no se pudo completar la limpieza RGB' : 'Detenido; control de iluminación devuelto';
    if (failure) this.notify(failure.message, 'warning');
  }
}
