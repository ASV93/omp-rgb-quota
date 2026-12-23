import { readFile } from 'node:fs/promises';
import { resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BACKGROUND } from './provider-utils.mjs';

export const defaults = Object.freeze({
  enabled: true,
  provider: 'auto',
  focusOnly: 'auto',
  nativeTimeoutMs: 3000,
  chromaBackground: DEFAULT_BACKGROUND,
  recoveryAttempts: 3,
  recoveryDelayMs: 1000,
  host: '127.0.0.1',
  port: 6742,
  lockPort: 6743,
  timeoutMs: 700,
  pollIntervalMs: 60000,
  maxAgeMs: 600000,
  deviceNames: [],
});

export function validateConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('La configuración RGB debe ser un objeto JSON.');
  const allowed = new Set([...Object.keys(defaults), 'ompBin']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new Error(`Opción RGB desconocida: ${key}`);
  }
  const config = { ...defaults, ...input };
  if (typeof config.enabled !== 'boolean') throw new Error('enabled debe ser booleano.');
  if (typeof config.focusOnly !== 'boolean' && config.focusOnly !== 'auto') throw new Error('focusOnly debe ser auto, true o false.');
  if (!Number.isInteger(config.recoveryAttempts) || config.recoveryAttempts < 0 || config.recoveryAttempts > 10) throw new Error('recoveryAttempts debe ser entero entre 0 y 10.');
  if (!Number.isInteger(config.recoveryDelayMs) || config.recoveryDelayMs < 100 || config.recoveryDelayMs > 30000) throw new Error('recoveryDelayMs debe estar entre 100 y 30000.');
  if (!['auto', 'chroma', 'icue', 'openrgb'].includes(config.provider)) throw new Error('provider debe ser auto, chroma, icue u openrgb.');
  if (!Number.isInteger(config.nativeTimeoutMs) || config.nativeTimeoutMs < 200 || config.nativeTimeoutMs > 5000) throw new Error('nativeTimeoutMs debe estar entre 200 y 5000.');
  if (config.chromaBackground !== null && (!config.chromaBackground || !['red', 'green', 'blue'].every(channel => Number.isInteger(config.chromaBackground[channel]) && config.chromaBackground[channel] >= 0 && config.chromaBackground[channel] <= 255))) {
    throw new Error('chromaBackground debe ser null o un color RGB válido.');
  }
  for (const field of ['host', 'ompBin']) {
    if (config[field] !== undefined && (typeof config[field] !== 'string' || !config[field].trim())) throw new Error(`${field} debe ser un texto no vacío.`);
  }
  const bounds = { port: [1, 65535], lockPort: [1, 65535], timeoutMs: [100, 800], pollIntervalMs: [10000, 3600000], maxAgeMs: [1000, 3600000] };
  for (const [field, [min, max]] of Object.entries(bounds)) {
    if (!Number.isInteger(config[field]) || config[field] < min || config[field] > max) throw new Error(`${field} debe ser entero entre ${min} y ${max}.`);
  }
  if (!Array.isArray(config.deviceNames) || config.deviceNames.some(name => typeof name !== 'string' || !name.trim())) throw new Error('deviceNames debe ser una lista de nombres no vacíos.');
  if (config.port === config.lockPort && ['localhost', '127.0.0.1', '::1'].includes(config.host)) throw new Error('lockPort debe ser distinto del puerto SDK.');
  return config;
}

export async function loadConfig(cwd, env = process.env) {
  const explicit = env.OMP_RGB_QUOTA_CONFIG;
  const paths = explicit ? [resolve(cwd, explicit)] : [...new Set([
    resolve(cwd, 'omp-rgb-quota.local.json'),
    fileURLToPath(new URL('../omp-rgb-quota.local.json', import.meta.url)),
  ])];
  let input = {};
  for (const path of paths) {
    try {
      input = JSON.parse(await readFile(path, 'utf8'));
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' || explicit) throw new Error('No se pudo leer la configuración JSON RGB.');
    }
  }
  const config = validateConfig(input);
  // El binario empaquetado de OMP también es su propio CLI. No ejecutar Bun/Node como si fueran OMP.
  if (!config.ompBin && /^omp(?:\.exe)?$/i.test(basename(process.execPath))) config.ompBin = process.execPath;
  return config;
}
