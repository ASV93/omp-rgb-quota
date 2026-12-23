import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

for (const dir of ['src', 'scripts', 'test']) {
  for (const name of await readdir(new URL(`../${dir}/`, import.meta.url))) {
    if (!name.endsWith('.mjs')) continue;
    const path = new URL(`../${dir}/${name}`, import.meta.url);
    const result = spawnSync(process.execPath, ['--check', fileURLToPath(path)], { stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status || 1);
  }
}
if (process.platform === 'win32') {
  const files = (await readdir(new URL('../src/', import.meta.url))).filter(name => name.endsWith('.ps1'));
  for (const name of files) {
    const path = fileURLToPath(new URL(`../src/${name}`, import.meta.url)).replaceAll("'", "''");
    const command = `$errors = $null; $tokens = $null; [System.Management.Automation.Language.Parser]::ParseFile('${path}', [ref]$tokens, [ref]$errors) | Out-Null; if ($errors.Count) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }`;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { stdio: 'inherit', windowsHide: true });
    if (result.status !== 0) process.exit(result.status || 1);
  }
}
console.log('Sintaxis correcta.');
