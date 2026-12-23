import { loadConfig } from './config.mjs';
import { createEnvironmentProbe } from './environment.mjs';
import { ChromaProvider } from './chroma.mjs';
import { IcueProvider } from './icue.mjs';
import { OpenRgbProvider } from './rgb.mjs';

const providers = [];
try {
  const config = await loadConfig(process.cwd());
  if (config.provider === 'openrgb') {
    const provider = new OpenRgbProvider(config);
    providers.push(provider);
    console.log(JSON.stringify(await provider.probe(), null, 2));
  } else {
    const environment = await createEnvironmentProbe()();
    const chroma = new ChromaProvider({ ...config, inventory: async () => environment.keyboards });
    const icue = new IcueProvider(config);
    providers.push(chroma, icue);
    const results = {};
    for (const [kind, provider] of [['chroma', chroma], ['icue', icue]]) {
      if (!environment.apps[kind] && !environment.keyboards.some(device => device.vendor === (kind === 'chroma' ? 'razer' : 'corsair'))) {
        results[kind] = { available: false, devices: [], reason: 'No se detecta la aplicación ni un teclado de este fabricante.', capabilities: provider.capabilities };
        continue;
      }
      try { results[kind] = { ...await provider.probe(), capabilities: provider.capabilities }; }
      catch (error) { results[kind] = { error: error.message }; process.exitCode = 1; }
    }
    console.log(JSON.stringify({ ...environment, providers: results }, null, 2));
  }
} catch (error) {
  console.error(error.message || 'No se pudieron consultar los proveedores RGB.');
  process.exitCode = 1;
} finally {
  await Promise.allSettled(providers.map(provider => provider.close()));
}
