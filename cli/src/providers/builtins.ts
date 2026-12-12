import { LocalPythonProvider } from './local-python.ts';
import { createVeedRegistry } from './veed.ts';
import { ExternalApiProvider, type ExternalOptions } from './external-api.ts';
import { OpenAICompatibleProvider } from './openai-compat.ts';
import { ReplicateProvider } from './replicate.ts';
import { FalProvider } from './fal-provider.ts';

export function createProviderRegistry(options?: Parameters<typeof createVeedRegistry>[0], external: ExternalOptions = {}) {
  const registry = createVeedRegistry(options);
  const { root, settings } = registry.config;
  const deps = { root, ...external };
  registry.register(new LocalPythonProvider(settings.get('local-python')));
  registry.register(new FalProvider(settings.get('fal'), deps));
  registry.register(new OpenAICompatibleProvider(settings.get('openai-compat'), deps));
  registry.register(new OpenAICompatibleProvider(settings.get('openrouter'), deps, true));
  registry.register(new ReplicateProvider(settings.get('replicate'), deps));
  registry.register(new ExternalApiProvider(settings.get('external-api'), deps));
  return registry;
}
