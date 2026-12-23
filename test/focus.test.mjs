import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { watchFocus } from '../src/focus.mjs';

function fakeTimers() {
  let now = 0;
  let nextId = 0;
  const pending = new Map();
  return {
    now: () => now,
    setTimeout(callback, delay) {
      const id = ++nextId;
      pending.set(id, { callback, at: now + delay });
      return id;
    },
    clearTimeout(id) { pending.delete(id); },
    advance(ms) {
      const end = now + ms;
      while (true) {
        const next = [...pending].filter(([, task]) => task.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        pending.delete(next[0]);
        now = next[1].at;
        next[1].callback();
      }
      now = end;
    },
    get size() { return pending.size; },
  };
}

function setup({ autoClose = true, ...options } = {}) {
  const children = [];
  let kills = 0;
  function makeChild() {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {
      kills++;
      if (autoClose) queueMicrotask(() => {
        child.emit('exit', null, 'SIGTERM');
        child.emit('close', null, 'SIGTERM');
      });
      return true;
    };
    children.push(child);
    return child;
  }
  const timers = fakeTimers();
  const changes = [];
  const errors = [];
  let invocation;
  const cleanup = watchFocus(value => changes.push(value), {
    platform: 'win32',
    processId: 1234,
    onError: error => errors.push(error),
    spawn: (...args) => { invocation = args; return makeChild(); },
    timers,
    ...options,
  });
  return { get child() { return children.at(-1); }, children, timers, changes, errors, cleanup,
    get kills() { return kills; }, get invocation() { return invocation; } };
}

test('no asume foco; JSONL parcial emite el primer false y cambios blur/focus', async () => {
  const run = setup();
  try {
    assert.deepEqual(run.changes, []);
    run.child.stdout.write('fal');
    assert.deepEqual(run.changes, []);
    run.child.stdout.write('se\r\ntr');
    assert.deepEqual(run.changes, [false]);
    run.child.stdout.write('ue\ntrue\nfalse\ntr');
    assert.deepEqual(run.changes, [false, true, false]);
    run.child.stdout.write('ue\n');
    assert.deepEqual(run.changes, [false, true, false, true]);
    assert.deepEqual(run.errors, []);
  } finally { await run.cleanup(); }
});

test('una línea malformada restaura y no admite salida posterior del mismo helper', async () => {
  const run = setup();
  run.child.stdout.write('true\n{"focused":true}\ntrue\n');
  assert.deepEqual(run.changes, [true, false]);
  assert.equal(run.errors.length, 1);
  assert.match(run.errors[0], /respuesta desconocida/);
  assert.equal(run.kills, 1);
  await run.cleanup();
  assert.equal(run.errors.length, 1);
});

test('salida inesperada cierra el foco incluso con JSON pendiente', async () => {
  const run = setup({ autoClose: false });
  run.child.stdout.write('true\nfal');
  run.child.emit('exit', 7, null);
  assert.deepEqual(run.changes, [true, false]);
  assert.match(run.errors[0], /terminó inesperadamente \(7\)/);
  run.child.emit('close', 7, null);
  await run.cleanup();
  assert.equal(run.errors.length, 1);
});

test('error de arranque falla cerrado aun sin primera muestra', async () => {
  const run = setup();
  run.child.emit('error', new Error('spawn ENOENT'));
  assert.deepEqual(run.changes, [false]);
  assert.match(run.errors[0], /No se pudo ejecutar/);
  await run.cleanup();
});

test('stderr no se ignora después de adquirir foco', async () => {
  const run = setup();
  run.child.stdout.write('true\n');
  run.child.stderr.write('Acceso denegado\n');
  assert.deepEqual(run.changes, [true, false]);
  assert.match(run.errors[0], /Acceso denegado/);
  await run.cleanup();
});

test('cleanup espera close, termina stdin y no deja callbacks ni listeners', async () => {
  const run = setup({ autoClose: false });
  run.child.stdout.write('true\n');
  const pending = run.cleanup();
  assert.equal(run.cleanup(), pending);
  assert.equal(run.kills, 1);
  assert.equal(run.child.stdin.writableEnded, true);
  let complete = false;
  pending.then(() => { complete = true; });
  await Promise.resolve();
  assert.equal(complete, false);
  run.child.stdout.write('false\n');
  run.child.stderr.write('mensaje tardío');
  run.child.emit('exit', 0, null);
  run.child.emit('close', 0, null);
  await pending;
  assert.deepEqual(run.changes, [true]);
  assert.deepEqual(run.errors, []);
  for (const event of ['error', 'exit', 'close']) assert.equal(run.child.listenerCount(event), 0);
  assert.equal(run.child.stdout.listenerCount('data'), 0);
  assert.equal(run.child.stderr.listenerCount('data'), 0);
});

test('plataforma incompatible no inventa foco ni lanza un proceso', async () => {
  let spawned = false;
  const run = setup({ platform: 'linux', spawn: () => { spawned = true; } });
  assert.deepEqual(run.changes, [false]);
  assert.match(run.errors[0], /solo está disponible en Windows/);
  assert.equal(spawned, false);
  await run.cleanup();
});

test('matcher nativo admite ancestros del mismo host, no otros hosts ni instancias ajenas', {
  skip: process.platform !== 'win32',
}, () => {
  const helper = fileURLToPath(new URL('../src/focus.ps1', import.meta.url)).replaceAll("'", "''");
  const temp = fileURLToPath(new URL('../.cache/tmp/', import.meta.url));
  mkdirSync(temp, { recursive: true });
  const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    $tokens = $null; $errors = $null
    $tree = [System.Management.Automation.Language.Parser]::ParseFile('${helper}', [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw ($errors | Out-String) }
    $source = $tree.Find({
      param($ast)
      $ast -is [System.Management.Automation.Language.StringConstantExpressionAst] -and $ast.Value.StartsWith('using System;')
    }, $true)
    # Ejecutar el mismo IsFocused compilado con respuestas WinAPI deterministas.
    # No se cambia el foco del escritorio ni se crean ventanas.
    $nativeSource = $source.Value -replace '\[DllImport\("user32.dll"\)\]\s*public static extern IntPtr GetForegroundWindow\(\);', @'
    public static int Stage = 0;
    public static IntPtr GetForegroundWindow() { return Stage == 1 ? IntPtr.Zero : new IntPtr(10); }
'@
    $nativeSource = $nativeSource -replace '\[DllImport\("user32.dll", SetLastError = true\)\]\s*public static extern uint GetWindowThreadProcessId\(IntPtr window, out uint processId\);', @'
    public static uint GetWindowThreadProcessId(IntPtr window, out uint processId) {
        processId = Stage == 4 ? 0u : 81812u;
        return Stage == 3 ? 0u : 1u;
    }
'@
    $nativeSource = $nativeSource -replace '\[DllImport\("user32.dll"\)\]\s*public static extern IntPtr GetAncestor\(IntPtr window, uint flags\);', @'
    public static IntPtr GetAncestor(IntPtr window, uint flags) { return Stage == 2 ? IntPtr.Zero : new IntPtr(10); }
'@
    Add-Type -TypeDefinition $nativeSource
    [uint32[]]$hosts = [OmpFocusNative]::SelectHosts(
      [uint32[]]@(7, 8, 81812, 5, 63112, 9),
      [string[]]@('powershell.exe', 'omp.exe', 'tern.exe', 'Code.exe', 'Tern.EXE', 'explorer.exe'))
    @{
      hosts = @($hosts)
      matches = @(1234, 81812, 63112, 999, 5, 9 | ForEach-Object {
        [OmpFocusNative]::MatchesProcess(1234, $hosts, $_)
      })
      otherNearest = @([OmpFocusNative]::SelectHosts(
        [uint32[]]@(3, 4, 5), [string[]]@('Code.exe', 'Tern.exe', 'CODE.EXE')))
      noHosts = @([OmpFocusNative]::SelectHosts(
        [uint32[]]@(9), [string[]]@('explorer.exe')))
      noHostMatch = [OmpFocusNative]::MatchesProcess(1234, [uint32[]]@(), 9)
      focusStates = @(0, 1, 0, 2, 0, 3, 0, 4, 0 | ForEach-Object {
        [OmpFocusNative]::Stage = $_
        [OmpFocusNative]::IsFocused(1234, $hosts, [IntPtr]::Zero)
      })
    } | ConvertTo-Json -Compress
  `], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
    env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    hosts: [81812, 63112],
    matches: [true, true, true, false, false, false],
    otherNearest: [3, 5],
    noHosts: [],
    noHostMatch: false,
    focusStates: [true, false, true, false, true, false, true, false, true],
  });
});

test('crash libera foco, espera backoff y permite recuperar con otro helper', async () => {
  const run = setup({ autoClose: false });
  try {
    const old = run.child;
    old.stdout.write('true\n');
    old.emit('exit', 7, null);
    assert.deepEqual(run.changes, [true, false]);
    run.timers.advance(60_000);
    assert.equal(run.children.length, 1, 'no reinicia antes de cerrar el proceso anterior');
    old.emit('close', 7, null);
    run.timers.advance(999);
    assert.equal(run.children.length, 1);
    run.timers.advance(1);
    assert.equal(run.children.length, 2);
    old.stdout.emit('data', 'true\n');
    old.emit('exit', 7, null);
    assert.deepEqual(run.changes, [true, false]);
    run.child.stdout.write('true\n');
    assert.deepEqual(run.changes, [true, false, true]);
  } finally {
    const pending = run.cleanup();
    run.child.emit('close', 0, null);
    await pending;
  }
});

test('horas sin cambios de foco no consultan ni reinician el helper', async () => {
  const run = setup();
  try {
    run.child.stdout.write('true\nfalse\n');
    run.timers.advance(12 * 60 * 60 * 1000);
    assert.equal(run.children.length, 1);
    assert.equal(run.timers.size, 0);
    assert.deepEqual(run.errors, []);
    run.child.stdout.write('true\n');
    assert.deepEqual(run.changes, [true, false, true]);
  } finally { await run.cleanup(); }
});

test('cleanup durante backoff cancela reinicio y callbacks tardíos', async () => {
  const run = setup();
  run.child.stdout.write('true\n');
  run.child.stderr.write('fallo real\n');
  await Promise.resolve();
  assert.equal(run.timers.size, 1);
  await run.cleanup();
  assert.equal(run.timers.size, 0);
  run.timers.advance(100_000);
  run.child.stdout.emit('data', 'true\n');
  assert.equal(run.children.length, 1);
  assert.deepEqual(run.changes, [true, false]);
  assert.equal(run.errors.length, 1);
});

test('errores persistentes usan backoff acotado y avisos limitados', async () => {
  const timers = fakeTimers();
  let attempts = 0;
  const run = setup({
    timers,
    spawn: () => { attempts++; throw new Error('no disponible'); },
  });
  try {
    assert.equal(attempts, 1);
    assert.deepEqual(run.changes, [false]);
    for (const [delay, expected] of [[1000, 2], [2000, 3], [4000, 4], [8000, 5], [16000, 6], [30000, 7], [30000, 8]]) {
      timers.advance(delay - 1);
      assert.equal(attempts, expected - 1);
      timers.advance(1);
      assert.equal(attempts, expected);
    }
    assert.equal(run.errors.length, 4);
    assert.deepEqual(run.changes, [false]);
  } finally { await run.cleanup(); }
  assert.equal(timers.size, 0);
});

test('env explícito y proceso objetivo llegan al helper sin heredar temporales de C', async () => {
  const run = setup({ env: { OMP_FOCUS_TEST: 'preserved' }, intervalMs: 125 });
  try {
    const [executable, args, options] = run.invocation;
    assert.equal(executable, 'powershell.exe');
    assert.deepEqual(args.slice(-4), ['-TargetProcessId', '1234', '-IntervalMs', '125']);
    assert.equal(options.env.OMP_FOCUS_TEST, 'preserved');
    assert.match(options.env.TEMP, /[\\/]\.cache[\\/]tmp[\\/]?$/);
    assert.equal(options.env.TMP, options.env.TEMP);
    assert.equal(options.env.TMPDIR, options.env.TEMP);
    assert.equal(options.windowsHide, true);
  } finally { await run.cleanup(); }
});
