import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { transientError } from './provider-utils.mjs';

const require = createRequire(import.meta.url);
let callbackType;
let windowSequence = 0;

export function createAccessState() {
  let granted = false;
  const pending = new Set();
  return {
    update(value) {
      granted = value;
      if (value) for (const resolve of [...pending]) resolve();
    },
    wait(timeoutMs, signal) {
      if (signal?.aborted) return Promise.reject(Object.assign(new Error('La espera de acceso Chroma fue cancelada.'), { code: 'RGB_CANCELLED' }));
      if (granted) return Promise.resolve();
      return new Promise((resolve, reject) => {
        let timer;
        const finish = error => {
          clearTimeout(timer);
          pending.delete(ready);
          signal?.removeEventListener('abort', abort);
          if (error) reject(error); else resolve();
        };
        const ready = () => finish();
        const abort = () => finish(Object.assign(new Error('La espera de acceso Chroma fue cancelada.'), { code: 'RGB_CANCELLED' }));
        pending.add(ready);
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => finish(transientError('Chroma no concedió acceso al teclado. Comprueba Chroma Apps y la prioridad de OMP en Synapse.', 'CHROMA_ACCESS_TIMEOUT')), timeoutMs);
      });
    },
  };
}

export function loadNativeSdk() {
  const root = process.env.SystemRoot;
  if (!root || process.arch !== 'x64') return null;
  const path = join(root, 'System32', 'RzChromaSDK64.dll');
  if (!existsSync(path)) return null;
  let koffi;
  try { koffi = require('koffi'); }
  catch { throw new Error('No se pudo cargar Koffi para Razer. Ejecuta npm ci --ignore-scripts.'); }
  let library;
  let user32;
  let kernel32;
  try {
    library = koffi.load(path);
    user32 = koffi.load('user32.dll');
    kernel32 = koffi.load('kernel32.dll');
    const init = library.func('int32_t __cdecl Init()');
    const uninit = library.func('int32_t __cdecl UnInit()');
    const registerEvents = library.func('int32_t __cdecl RegisterEventNotification(void *window)');
    const unregisterEvents = library.func('int32_t __cdecl UnregisterEventNotification()');
    const createEffect = library.func('int32_t __cdecl CreateKeyboardEffect(int32_t effect, const void *parameters, void *effectId)');
    callbackType ||= koffi.proto('__stdcall', 'OmpRgbQuotaWindowProc', 'intptr_t', ['void *', 'uint32_t', 'uintptr_t', 'intptr_t']);
    const WindowClass = koffi.struct({
      style: 'uint32_t', procedure: koffi.pointer(callbackType), classExtra: 'int32_t', windowExtra: 'int32_t',
      instance: 'void *', icon: 'void *', cursor: 'void *', background: 'void *', menuName: 'str16', className: 'str16',
    });
    const registerClass = user32.func('__stdcall', 'RegisterClassW', 'uint16_t', [koffi.pointer(WindowClass)]);
    const unregisterClass = user32.func('int32_t __stdcall UnregisterClassW(str16 name, void *instance)');
    const createWindow = user32.func('void * __stdcall CreateWindowExW(uint32_t exStyle, str16 className, str16 title, uint32_t style, int32_t x, int32_t y, int32_t width, int32_t height, void *parent, void *menu, void *instance, void *parameters)');
    const destroyWindow = user32.func('int32_t __stdcall DestroyWindow(void *window)');
    const defaultProcedure = user32.func('intptr_t __stdcall DefWindowProcW(void *window, uint32_t message, uintptr_t wParam, intptr_t lParam)');
    const peek = user32.func('int32_t __stdcall PeekMessageW(void *message, void *window, uint32_t min, uint32_t max, uint32_t remove)');
    const dispatch = user32.func('intptr_t __stdcall DispatchMessageW(const void *message)');
    const moduleHandle = kernel32.func('void * __stdcall GetModuleHandleW(str16 name)');
    const instance = moduleHandle(null);
    const access = createAccessState();
    let window;
    let callback;
    let className;
    let registered = false;
    let timer;
    let waitController;
    const disposeEvents = () => {
      clearInterval(timer);
      timer = undefined;
      waitController?.abort();
      waitController = undefined;
      access.update(false);
      if (registered) { unregisterEvents(); registered = false; }
      if (window) { destroyWindow(window); window = null; }
      if (className) { unregisterClass(className, instance); className = null; }
      if (callback) { koffi.unregister(callback); callback = null; }
    };
    return {
      init() {
        const result = init();
        if (result !== 0) return result;
        try {
          access.update(false);
          waitController = new AbortController();
          callback = koffi.register((hwnd, message, wParam, lParam) => {
            if (message === 0xa000 && Number(wParam) === 2) { access.update(Number(lParam) === 1); return 0; }
            return defaultProcedure(hwnd, message, wParam, lParam);
          }, koffi.pointer(callbackType));
          className = `OmpRgbQuota_${process.pid}_${++windowSequence}`;
          if (!registerClass({ style: 0, procedure: callback, classExtra: 0, windowExtra: 0, instance, icon: null, cursor: null, background: null, menuName: null, className })) throw new Error('No se pudo registrar la ventana de eventos Chroma.');
          // Ventana invisible: recibe eventos del SDK; nunca se muestra ni obtiene foco.
          window = createWindow(0, className, '', 0, 0, 0, 0, 0, null, null, instance, null);
          if (!window) throw new Error('No se pudo crear la ventana de eventos Chroma.');
          const registration = registerEvents(window);
          if (registration !== 0) throw new Error(`Chroma no permite registrar eventos: código ${registration}.`);
          registered = true;
          const message = Buffer.alloc(48); // sizeof(MSG) en Windows x64.
          timer = setInterval(() => {
            for (let count = 0; count < 64 && peek(message, window, 0, 0, 1); count++) dispatch(message);
          }, 20);
          timer.unref();
          return 0;
        } catch (error) { disposeEvents(); uninit(); throw error; }
      },
      waitReady(timeoutMs, signal) {
        const combined = signal ? AbortSignal.any([signal, waitController.signal]) : waitController.signal;
        return access.wait(timeoutMs, combined);
      },
      cancelWait() { waitController?.abort(); },
      uninit() { disposeEvents(); return uninit(); },
      createKeyboardEffect: createEffect,
      unload() { disposeEvents(); library.unload(); user32.unload(); kernel32.unload(); },
    };
  } catch (error) {
    library?.unload();
    user32?.unload();
    kernel32?.unload();
    throw new Error(`No se pudo cargar el SDK nativo Razer: ${error.message}`);
  }
}
