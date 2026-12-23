import { loadConfig } from './config.mjs';
import { QuotaController } from './controller.mjs';
import { readQuota } from './quota.mjs';
import { RgbProvider } from './providers.mjs';

export default function rgbQuota(pi) {
  let controller;
  let config;
  let cwd;
  let context;
  let initializing;
  const notify = (message, level) => context?.ui.notify(`[RGB quota] ${message}`, level);

  async function initialize(ctx) {
    context = ctx;
    if (controller) return controller;
    if (initializing) return initializing;
    initializing = (async () => {
      cwd = ctx.cwd;
      config = await loadConfig(cwd);
      controller = new QuotaController({
        config,
        providerFactory: () => new RgbProvider(config),
        readQuota: options => readQuota({ ...options, cwd }),
        notify,
      });
      return controller;
    })();
    try { return await initializing; } finally { initializing = undefined; }
  }

  pi.on('session_start', async (_event, ctx) => {
    // Background jobs and headless children must not compete with interactive sessions.
    if (!ctx.hasUI || ctx.mode === 'print' || ctx.mode === 'json') return;
    try {
      const instance = await initialize(ctx);
      if (config.enabled) await instance.start();
    } catch (error) {
      notify(error.message, 'warning');
    }
  });

  pi.on('session_shutdown', async () => { await controller?.stop(); });

  pi.registerCommand('rgb-quota', {
    description: 'Barra de cuota RGB: status | refresh | on | off',
    handler: async (args, ctx) => {
      try {
        const instance = await initialize(ctx);
        const action = args.trim() || 'status';
        if (action === 'on') { await instance.start(); await instance.refresh(); }
        else if (action === 'off') await instance.stop();
        else if (action === 'refresh') {
          if (!instance.enabled) throw new Error('Activa primero la barra con /rgb-quota on.');
          await instance.refresh();
        } else if (action !== 'status') throw new Error('Uso: /rgb-quota status | refresh | on | off');
        notify(instance.status, 'info');
      } catch (error) { notify(error.message, 'warning'); }
    },
  });
}
