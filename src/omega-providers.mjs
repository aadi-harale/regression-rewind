import { ProviderRegistry, createProviderFromModel } from '@future-agi/omega-core';
import { detectModelProviderStatus } from './config.mjs';

export class ProviderConfigurationError extends Error {
  constructor(status) {
    super(`Live Omega model provider is not configured: ${status.reason}`);
    this.name = 'ProviderConfigurationError';
    this.code = 'PROVIDER_NOT_CONFIGURED';
    this.status = status;
  }
}

/**
 * Builds an Omega ProviderRegistry from environment variables (OMEGA_MODEL + matching vendor key)
 * or from explicitly injected test providers. Fails closed without falling back to EchoModelProvider.
 */
export function createOmegaProviderRegistry({
  omegaModel = '',
  env = process.env,
  injectedProviders = null
} = {}) {
  const registry = new ProviderRegistry();
  if (Array.isArray(injectedProviders) && injectedProviders.length > 0) {
    for (const provider of injectedProviders) {
      registry.register(provider);
    }
    return {
      registry,
      mode: 'injected',
      modelId: injectedProviders[0].id
    };
  }

  const status = detectModelProviderStatus(omegaModel, env);
  if (!status.configured) {
    throw new ProviderConfigurationError(status);
  }

  const provider = createProviderFromModel(status.model, {
    env,
    ...(status.activeKeyName ? { apiKey: env[status.activeKeyName] } : {})
  });
  registry.register(provider);
  return {
    registry,
    mode: 'live',
    modelId: provider.id,
    vendor: status.vendor
  };
}
