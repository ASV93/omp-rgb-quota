import { loadConfig } from './config.mjs';
import { QuotaController } from './controller.mjs';
import { RgbProvider } from './providers.mjs';
import { readQuota } from './quota.mjs';

const args = process.argv.slice(2);
const seconds = args.length === 2 && args[0] === '--seconds' ? Number(args[1]) : 0;
if (args.length && (!Number.isInteger(seconds) || seconds < 1 || seconds > 600)) {
  console.error('Uso: npm run preview -- [--seconds 1..600]');
  process.exitCode = 1;
} else {
  const config = await loadConfig(process.cwd());
  const controller = new QuotaController({
    config,
    providerFactory: () => new RgbProvider(config),
    readQuota: options => readQuota({ ...options, cwd: process.cwd() }),
    notify: message => console.error(message),
  });
  let finished;
  const done = new Promise(resolve => { finished = resolve; });
  let stopping;
  const stop = () => stopping ||= (async () => {
    clearInterval(statusTimer);
    clearTimeout(deadline);
    try { await controller.stop(); console.log(controller.status); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
    finally { finished(); }
  })();
  let last;
  const statusTimer = setInterval(() => {
    if (controller.status !== last) { last = controller.status; console.log(last); }
  }, 100);
  const deadline = seconds ? setTimeout(() => { void stop(); }, seconds * 1000) : undefined;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try { await controller.start(); }
  catch (error) { console.error(error.message); process.exitCode = 1; await stop(); }
  await done;
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
}
