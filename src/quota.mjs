import { execFile } from 'node:child_process';

const WINDOW_MS = 18_000_000;
const FUTURE_TOLERANCE_MS = 60_000;
const FLOAT_TOLERANCE = 1e-10;
const BLACK = { red: 0, green: 0, blue: 0 };

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value) {
  return Math.min(1, Math.max(0, value));
}

function stablePercent(value) {
  const nearest = Math.round(value);
  return Math.abs(value - nearest) <= FLOAT_TOLERANCE ? nearest : value;
}

export function barColors(remainingPercent) {
  if (!finiteNumber(remainingPercent)) {
    throw new Error('El porcentaje de cuota no es válido.');
  }
  const percent = stablePercent(Math.min(100, Math.max(0, remainingPercent)));
  const scaled = percent * 12 / 100;
  const nearest = Math.round(scaled);
  const count = Math.floor(Math.abs(scaled - nearest) <= Number.EPSILON * 16 ? nearest : scaled);
  const color = percent <= 45 ? { red: 255, green: 0, blue: 0 }
    : percent <= 65 ? { red: 255, green: 255, blue: 0 }
      : percent <= 95 ? { red: 0, green: 255, blue: 0 }
        : { red: 0, green: 0, blue: 255 };
  return Array.from({ length: 12 }, (_, index) => ({ ...(index < count ? color : BLACK) }));
}

function timestamp(value) {
  if (finiteNumber(value)) return value;
  if (typeof value !== 'string' || value.trim() === '' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return NaN;
  return Date.parse(value);
}

function remainingFraction(amount) {
  if (!amount || typeof amount !== 'object') return undefined;
  // Match OMP's resolveUsedFraction precedence before using remaining-only data.
  if (finiteNumber(amount.usedFraction)) return 1 - clamp(amount.usedFraction);
  if (finiteNumber(amount.used) && finiteNumber(amount.limit) && amount.limit > 0) {
    return 1 - clamp(amount.used / amount.limit);
  }
  const percent = amount.unit === 'percent' || amount.unit === '%';
  if (percent && finiteNumber(amount.used)) return 1 - clamp(amount.used / 100);
  if (finiteNumber(amount.remainingFraction)) return clamp(amount.remainingFraction);
  if (finiteNumber(amount.remaining) && finiteNumber(amount.limit) && amount.limit > 0) {
    return clamp(amount.remaining / amount.limit);
  }
  if (percent && finiteNumber(amount.remaining)) return clamp(amount.remaining / 100);
  return undefined;
}

function primaryWindow(limit) {
  if (!limit || limit.id !== 'openai-codex:primary' || limit.scope?.modelId != null) return false;
  const window = limit.window;
  if (!window || typeof window !== 'object') return false;
  if (window.durationMs !== undefined) return window.durationMs === WINDOW_MS;
  return window.id === '5h';
}

export function selectQuota(payload, { now = Date.now(), maxAgeMs = 600_000 } = {}) {
  if (!finiteNumber(now) || !finiteNumber(maxAgeMs) || maxAgeMs < 0) {
    throw new Error('La configuración de vigencia de cuota no es válida.');
  }
  if (!Array.isArray(payload?.reports)) throw new Error('El informe de cuota no es válido.');
  // OMP publica el cálculo de su resumen: capacidad en cuentas, separada por
  // ventana y medidor. No promediar de nuevo ni mezclar chat con Spark/créditos.
  const capacity = payload.capacity?.['openai-codex'];
  const windows = Array.isArray(capacity) ? capacity.filter(window =>
    window?.meter === 'chat' && (window.durationMs === WINDOW_MS
      || (window.durationMs === undefined && window.window === '5h'))) : [];
  if (windows.length !== 1) throw new Error('OMP no publica una cuota agregada inequívoca de cinco horas.');
  const summary = windows[0];
  if (!Number.isInteger(summary.accounts) || summary.accounts < 1
    || !finiteNumber(summary.remainingAccounts) || summary.remainingAccounts < 0
    || summary.remainingAccounts > summary.accounts) {
    throw new Error('La capacidad agregada de OMP no es válida.');
  }
  const reports = payload.reports.filter(report =>
    report?.provider === 'openai-codex' && Array.isArray(report.limits) && report.limits.some(primaryWindow));
  if (reports.length !== summary.accounts) {
    throw new Error('Los informes y la cuota agregada de OMP no coinciden.');
  }
  let fetchedAt = Infinity;
  let resetsAt;
  for (const report of reports) {
    const fetched = timestamp(report.fetchedAt);
    if (!Number.isFinite(fetched) || fetched > now + FUTURE_TOLERANCE_MS || now - fetched > maxAgeMs) {
      throw new Error('El informe de cuota está caducado o tiene una fecha no válida.');
    }
    fetchedAt = Math.min(fetchedAt, fetched);
    const limits = report.limits.filter(primaryWindow);
    if (limits.length !== 1) throw new Error('No hay un límite principal inequívoco de cinco horas.');
    const limit = limits[0];
    if (remainingFraction(limit.amount) === undefined) throw new Error('La cuota restante es desconocida.');
    if (limit.window.resetsAt !== undefined) {
      const reset = timestamp(limit.window.resetsAt);
      if (!Number.isFinite(reset) || reset <= now) {
        throw new Error('La ventana de cuota ha vencido o tiene una fecha de reinicio no válida.');
      }
      resetsAt = resetsAt === undefined ? reset : Math.min(resetsAt, reset);
    }
  }
  return {
    remainingPercent: stablePercent(summary.remainingAccounts / summary.accounts * 100),
    fetchedAt,
    resetsAt,
    accounts: summary.accounts,
  };
}

function abortError() {
  const error = new Error('La consulta de cuota se ha cancelado.');
  error.name = 'AbortError';
  return error;
}

export async function readQuota({ ompBin = 'omp', maxAgeMs, signal, cwd } = {}) {
  if (signal?.aborted) throw abortError();
  if (typeof ompBin !== 'string' || ompBin.length === 0) throw new Error('El ejecutable de OMP no es válido.');
  const stdout = await new Promise((resolve, reject) => {
    try {
      execFile(ompBin, ['usage', '--json', '--provider', 'openai-codex', '--no-extensions'], {
        cwd,
        signal,
        shell: false,
        timeout: 10_000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true,
      }, (error, output) => {
        if (!error) return resolve(output);
        if (signal?.aborted || error.code === 'ABORT_ERR') return reject(abortError());
        if (error.code === 'ENOENT') return reject(new Error('No se encuentra el ejecutable de OMP configurado.'));
        if (error.killed || error.code === 'ETIMEDOUT') return reject(new Error('La consulta de cuota superó el tiempo permitido.'));
        reject(new Error('No se pudo consultar la cuota de OMP.'));
      });
    } catch {
      reject(new Error('No se pudo iniciar la consulta de cuota de OMP.'));
    }
  });
  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch {
    throw new Error('OMP no devolvió un informe de cuota JSON válido.');
  }
  return selectQuota(payload, { maxAgeMs });
}
