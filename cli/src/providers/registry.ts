import { join } from 'node:path';
import { readPrefs } from '../transcript/preferences.ts';
import { loadProviderConfig, providerName, providerVariable, type Fallback } from './config.ts';
import type { AIProvider, AITask, ProviderEstimate, TaskRequest } from './types.ts';

const defaults: Partial<Record<AITask, string>> = {
  removeBackground: 'veed',
  talkingHead: 'veed',
  lipsync: 'fal',
};

export interface ProviderSelection<T extends AITask> {
  provider: AIProvider & (T extends AITask ? Required<Pick<AIProvider, T>> : never);
  /** Only inherited from the recorded WhisperX choice, never propagated to a fallback. */
  recordedModel?: string;
  fallback: boolean;
  skipped: readonly string[];
  estimate?: ProviderEstimate;
}

function blocked(policy: Fallback, estimate?: ProviderEstimate): string | undefined {
  if (!policy.allowCloudUpload && estimate?.sendsDataTo.length !== 0) {
    return 'external transfer possible. Review fallback.allowCloudUpload';
  }
  if (!policy.allowPaidFallback && estimate?.cost?.amount !== 0) {
    return 'charge possible. Review fallback.allowPaidFallback';
  }
}

export class ProviderRegistry {
  private readonly providers = new Map<string, AIProvider>();

  constructor(readonly config = loadProviderConfig()) {}

  register(provider: AIProvider): void {
    const name = providerName(provider.name, 'provider.name');
    if (this.providers.has(name)) throw new Error('Duplicate provider: ' + name);
    for (const task of provider.capabilities) {
      if (typeof provider[task] !== 'function') throw new Error(name + ' declares but does not implement ' + task);
    }
    this.providers.set(name, provider);
  }

  get(name: string): AIProvider | undefined {
    return this.providers.get(name);
  }

  list(): AIProvider[] {
    return [...this.providers.values()];
  }

  /** Resolve before dispatch. Never retry a submitted job or grant spending approval here.
   * An explicit CLI choice pins the provider even when the project allows fallback. */
  async resolve<R extends TaskRequest>(request: R, explicit?: string): Promise<ProviderSelection<R['task']>> {
    const { task, input } = request;
    input.signal?.throwIfAborted();
    const policy = this.config.fallback;
    let primary = explicit === undefined ? this.config.providers[task] : providerName(explicit, '--provider');
    let recordedModel: string | undefined;
    if (!primary && task === 'transcribe') {
      const recorded = await readPrefs(join(this.config.root, '.open-edit-prefs.json'));
      if (recorded.prefs) {
        primary = recorded.prefs.provider;
        if (primary === 'whisperx') recordedModel = recorded.prefs.model;
      } else if (recorded.state !== 'absent') {
        throw new Error(recorded.reason + '. Repair the preferences or explicitly select a provider.');
      }
    }
    if (task === 'transcribe' && primary === 'custom') {
      throw new Error('For custom transcription run openedit whisper <json> <media>.');
    }
    if (task === 'transcribe' && primary === 'whisperx') primary = 'local-python';

    const alternatives = explicit === undefined && policy.enabled ? policy.order : [];
    // An explicitly configured fallback order also covers an unconfigured task.
    if (!primary && !alternatives.length) primary = defaults[task];
    const names = new Set(primary ? [primary, ...alternatives] : alternatives);
    const skipped: string[] = [];
    for (const name of names) {
      input.signal?.throwIfAborted();
      const provider = this.get(name);
      if (!provider) {
        skipped.push(name + ': not registered');
        continue;
      }
      if (!provider.capabilities.includes(task) || typeof provider[task] !== 'function') {
        skipped.push(name + ': does not support ' + task);
        continue;
      }
      const available = await provider.isAvailable(task);
      input.signal?.throwIfAborted();
      if (!available) {
        const diagnosis = await provider.diagnose?.(task);
        skipped.push(name + ': ' + (diagnosis && !diagnosis.available
          ? diagnosis.reason + '. ' + diagnosis.remedy : 'unavailable'));
        continue;
      }
      const fallback = name !== primary;
      let estimate: ProviderEstimate | undefined;
      if (fallback) {
        estimate = await provider.estimate?.(request);
        const reason = blocked(policy, estimate);
        if (reason) {
          skipped.push(name + ': ' + reason);
          continue;
        }
      }
      input.signal?.throwIfAborted();
      return {
        // Checked both the capability and the handler above. Keep the original instance for method binding.
        provider: provider as ProviderSelection<R['task']>['provider'],
        recordedModel: fallback ? undefined : recordedModel,
        fallback, skipped, estimate,
      };
    }
    input.signal?.throwIfAborted();
    throw new Error([
      'No usable provider for ' + task + '.', ...skipped,
      'Set ' + providerVariable(task) + ' or providers.' + task + ' in openedit.config.json.',
    ].join('\n'));
  }
}
