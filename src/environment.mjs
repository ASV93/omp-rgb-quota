import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

export function createEnvironmentProbe({ platform = process.platform, execute = promisify(execFile), cacheMs = 10000 } = {}) {
  let cached;
  let expiresAt = 0;
  let pending;
  return async () => {
    if (platform !== 'win32') return { keyboards: [], apps: { chroma: false, icue: false } };
    if (cached && Date.now() < expiresAt) return cached;
    if (pending) return pending;
    pending = (async () => {
      let value;
      try {
        const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./windows-devices.ps1', import.meta.url))], {
          windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024, encoding: 'utf8',
        });
        value = JSON.parse(stdout.replace(/^\uFEFF/, ''));
        if (!Array.isArray(value.keyboards) || typeof value.apps?.chroma !== 'boolean' || typeof value.apps?.icue !== 'boolean') throw new Error();
      } catch { throw new Error('No se pudo consultar el inventario de teclados y aplicaciones RGB de Windows.'); }
      cached = value;
      expiresAt = Date.now() + cacheMs;
      return value;
    })();
    try { return await pending; } finally { pending = undefined; }
  };
}
