import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { barColors, selectQuota, readQuota } from '../src/quota.mjs';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const RED = { red: 255, green: 0, blue: 0 };
const YELLOW = { red: 255, green: 255, blue: 0 };
const GREEN = { red: 0, green: 255, blue: 0 };
const BLUE = { red: 0, green: 0, blue: 255 };
const BLACK = { red: 0, green: 0, blue: 0 };

function report(now = NOW) {
  return {
    provider: 'openai-codex', fetchedAt: now,
    limits: [{
      id: 'openai-codex:primary', scope: {},
      window: { id: '5h', durationMs: 18000000, resetsAt: now + 60000 },
      amount: { usedFraction: 0.25, unit: 'percent' },
    }],
  };
}
function payload(now = NOW) {
  return {
    reports: [report(now), report(now)],
    capacity: { 'openai-codex': [{ window: '5h', durationMs: 18000000, meter: 'chat', accounts: 2, usedAccounts: 0.5, remainingAccounts: 1.5 }] },
  };
}
const summary = value => value.capacity['openai-codex'][0];
const select = value => selectQuota(value, { now: NOW });

for (const [percent, count, color] of [
  [0, 0, RED], [45, 5, RED], [46, 5, YELLOW], [65, 7, YELLOW],
  [66, 7, GREEN], [95, 11, GREEN], [96, 11, BLUE], [100, 12, BLUE],
]) {
  test(`barra ${percent}%: ${count} teclas`, () => {
    assert.deepEqual(barColors(percent), Array.from({ length: 12 }, (_, i) => i < count ? color : BLACK));
  });
}

test('la precisión flotante no cambia colores ni pierde LEDs en fronteras', () => {
  assert.deepEqual(barColors((1 - 0.55) * 100), barColors(45));
  assert.deepEqual(barColors(64.99999999999999), barColors(65));
  assert.deepEqual(barColors(94.99999999999999), barColors(95));
  assert.deepEqual(barColors(45.000000001)[0], YELLOW);
  assert.deepEqual(barColors(65.000000001)[0], GREEN);
  assert.deepEqual(barColors(95.000000001)[0], BLUE);
  assert.deepEqual(barColors(100 / 6).slice(0, 3), [RED, RED, BLACK]);
  assert.deepEqual(barColors(100 / 6 - 0.000001).slice(0, 2), [RED, BLACK]);
  assert.deepEqual(barColors(-10), barColors(0));
  assert.deepEqual(barColors(110), barColors(100));
  for (const invalid of [NaN, Infinity, null, '45']) assert.throws(() => barColors(invalid));
});

test('usa capacity de OMP como autoridad sin recalcular la media de informes', () => {
  const value = payload();
  summary(value).remainingAccounts = 1.76;
  summary(value).usedAccounts = 0.24;
  assert.deepEqual(select(value), { remainingPercent: 88, fetchedAt: NOW, resetsAt: NOW + 60000, accounts: 2 });
});

test('una cuenta al 0 % y otra al 100 % dan el 50 % agregado', () => {
  const value = payload();
  value.reports[0].limits[0].amount.usedFraction = 1;
  value.reports[1].limits[0].amount.usedFraction = 0;
  Object.assign(summary(value), { usedAccounts: 1, remainingAccounts: 1 });
  assert.equal(select(value).remainingPercent, 50);
});

test('dos credenciales con el mismo correo/ID no se confunden con ventanas', () => {
  const value = payload();
  for (const report of value.reports) {
    report.metadata = { email: 'same@example.test', accountId: 'same' };
    report.limits.push({ id: 'openai-codex:secondary', window: { id: '7d', durationMs: 604800000 }, amount: { usedFraction: 1 } });
  }
  value.capacity['openai-codex'].push(
    { window: '7d', durationMs: 604800000, meter: 'chat', accounts: 2, remainingAccounts: 0 },
    { window: '5h', durationMs: 18000000, meter: 'spark', accounts: 2, remainingAccounts: 0 },
    { window: 'Spend cap', meter: 'credits', accounts: 2, remainingAccounts: 0 },
  );
  assert.equal(select(value).remainingPercent, 75);
});

test('todas las cuentas agotadas o completas conservan 0/100 %', () => {
  for (const [remainingAccounts, percent] of [[0, 0], [2, 100]]) {
    const value = payload();
    summary(value).remainingAccounts = remainingAccounts;
    assert.equal(select(value).remainingPercent, percent);
  }
});

test('no inventa una media si falta capacity, chat 5h o hay ventanas ambiguas', () => {
  const missing = payload();
  delete missing.capacity;
  assert.throws(() => select(missing), /agregada/);
  for (const mutate of [s => { s.meter = 'spark'; }, s => { s.durationMs = 604800000; }, s => { s.accounts = 0; }, s => { s.remainingAccounts = null; }, s => { s.remainingAccounts = Infinity; }, s => { s.remainingAccounts = -1; }, s => { s.remainingAccounts = 3; }]) {
    const value = payload();
    mutate(summary(value));
    assert.throws(() => select(value));
  }
  const duplicate = payload();
  duplicate.capacity['openai-codex'].push({ ...summary(duplicate) });
  assert.throws(() => select(duplicate), /inequívoca/);
  assert.throws(() => select(null), /no es válido/);
});

test('valida todos los informes que contribuyen, no solo el más reciente', () => {
  for (const fetchedAt of [undefined, null, 'invalid', NaN, NOW - 600001, NOW + 60001]) {
    const value = payload();
    value.reports[1].fetchedAt = fetchedAt;
    assert.throws(() => select(value), /fecha|caducado/);
  }
  const value = payload();
  value.reports[0].fetchedAt = new Date(NOW - 1000).toISOString();
  value.reports[0].limits[0].window.resetsAt = new Date(NOW + 1000).toISOString();
  assert.equal(select(value).fetchedAt, NOW - 1000);
  assert.equal(select(value).resetsAt, NOW + 1000);
  value.reports[1].fetchedAt = NOW - 600000;
  assert.equal(select(value).remainingPercent, 75);
  assert.throws(() => selectQuota(value, { maxAgeMs: -1 }));
});

test('reinicio pasado, cuota desconocida o agregado sin informes no producen barra ficticia', () => {
  for (const resetsAt of [null, 'invalid', NaN, NOW, NOW - 1]) {
    const value = payload();
    value.reports[1].limits[0].window.resetsAt = resetsAt;
    assert.throws(() => select(value), /reinicio|vencido/);
  }
  const unknown = payload();
  unknown.reports[1].limits[0].amount = {};
  assert.throws(() => select(unknown), /desconocida/);
  const missing = payload();
  missing.reports.pop();
  assert.throws(() => select(missing), /no coinciden/);
  const spark = payload();
  spark.reports[1].limits[0].id = 'openai-codex:spark:primary';
  assert.throws(() => select(spark), /no coinciden/);
  const scoped = payload();
  scoped.reports[1].limits[0].scope.modelId = 'spark';
  assert.throws(() => select(scoped), /no coinciden/);
});

test('las cuentas sin informe no cambian el agregado de cuentas reportadas de OMP', () => {
  const value = payload();
  value.accountsWithoutUsage = [{ provider: 'openai-codex' }];
  assert.equal(select(value).remainingPercent, 75);
});

await mkdir(path.resolve('.cache/tmp'), { recursive: true });
const tempRoot = await mkdtemp(path.resolve('.cache/tmp/quota-tests-'));
after(() => rm(tempRoot, { recursive: true, force: true }));
async function executableFixture(source) {
  const cwd = await mkdtemp(path.join(tempRoot, 'command with spaces '));
  await writeFile(path.join(cwd, 'usage'), source);
  return { ompBin: process.execPath, cwd };
}

test('consulta el proceso sin shell con los argumentos de proveedor y sin extensiones', async () => {
  const value = payload(Date.now());
  const options = await executableFixture(`
    import assert from 'node:assert/strict';
    assert.deepEqual(process.argv.slice(2), ['--json', '--provider', 'openai-codex', '--no-extensions']);
    process.stdout.write(${JSON.stringify(JSON.stringify(value))});
  `);
  assert.equal((await readQuota(options)).remainingPercent, 75);
});

test('errores y JSON inválido no filtran stderr ni detalles sensibles', async () => {
  const options = await executableFixture("process.stderr.write('SECRET_TOKEN private@example.test'); process.exit(1);");
  await assert.rejects(readQuota(options), error => /No se pudo/.test(error.message) && !/SECRET|@|stderr/.test(error.message) && error.cause === undefined);
  const invalid = await executableFixture("process.stdout.write('not-json SECRET_TOKEN');");
  await assert.rejects(readQuota(invalid), error => /JSON válido/.test(error.message) && !error.message.includes('SECRET'));
  await assert.rejects(readQuota({ ompBin: path.join(tempRoot, 'missing & command.exe') }), /No se encuentra/);
  await assert.rejects(readQuota({ ompBin: 'invalid\0SECRET_TOKEN' }), error => /No se pudo iniciar/.test(error.message) && !error.message.includes('SECRET'));
});

test('cancelación previa y durante un proceso no deja una consulta pendiente', async () => {
  const prior = new AbortController();
  prior.abort();
  await assert.rejects(readQuota({ signal: prior.signal }), { name: 'AbortError' });
  const options = await executableFixture('setInterval(() => {}, 1000);');
  const controller = new AbortController();
  const pending = readQuota({ ...options, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});
