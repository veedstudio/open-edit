import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { workspaceRoot } from '../config.ts';
import type { AITask } from './types.ts';

const variables = {
  transcribe: 'TRANSCRIBE',
  tts: 'TTS',
  removeBackground: 'REMOVE_BACKGROUND',
  lipsync: 'LIPSYNC',
  cleanAudio: 'CLEAN_AUDIO',
  generateVideo: 'GENERATE_VIDEO',
  talkingHead: 'TALKING_HEAD',
  analyzeSpeakers: 'ANALYZE_SPEAKERS',
  eraseObject: 'ERASE_OBJECT',
} satisfies Record<AITask, string>;

export const providerVariable = (task: AITask) => 'OPENEDIT_PROVIDER_' + variables[task];

export interface Fallback {
  enabled: boolean;
  order: readonly string[];
  allowCloudUpload: boolean;
  allowPaidFallback: boolean;
}

type Settings = Record<string, unknown>;

export interface ProviderConfig {
  root: string;
  providers: Partial<Record<AITask, string>>;
  fallback: Fallback;
  /** Provider-specific sections are validated by their own adapters. */
  settings: ReadonlyMap<string, Settings>;
}

export function providerName(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][\w.-]*$/.test(value)) {
    throw new Error(field + ' must be a provider name such as local-python');
  }
  return value;
}

function object(value: unknown, field: string): Settings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(field + ' must be an object');
  return value as Settings;
}

function parseFallback(value: unknown, path: string): Fallback {
  const raw = object(value, path);
  for (const key of Object.keys(raw)) {
    if (!['enabled', 'order', 'allowCloudUpload', 'allowPaidFallback'].includes(key)) {
      throw new Error(path + ': unknown fallback field ' + key);
    }
    if (key !== 'order' && typeof raw[key] !== 'boolean') throw new Error(path + '.' + key + ' must be boolean');
  }
  const order = raw.order === undefined ? [] : raw.order;
  if (!Array.isArray(order) || (raw.enabled && !order.length)) {
    throw new Error(path + '.order must list providers when fallback is enabled');
  }
  return {
    enabled: raw.enabled === true,
    order: order.map(name => providerName(name, path + '.order')),
    allowCloudUpload: raw.allowCloudUpload === true,
    allowPaidFallback: raw.allowPaidFallback === true,
  };
}

function readConfig(path: string): Settings {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('Cannot read ' + path + '. Check file permissions.', { cause: error });
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(path + ' is not valid JSON');
  }
  return object(value, path);
}

/** Merge task selections individually. Replace whole fallback policies and adapter
 * sections so a project cannot inherit upload permissions or keys for a different endpoint. */
export function loadProviderConfig(options: { root?: string; home?: string; env?: NodeJS.ProcessEnv } = {}): ProviderConfig {
  const env = options.env ?? process.env;
  const root = options.root ?? (env.OPEN_EDIT_ROOT || workspaceRoot());
  const providers: ProviderConfig['providers'] = {};
  const settings = new Map<string, Settings>();
  let fallback = parseFallback({}, 'fallback');
  for (const dir of new Set([options.home ?? homedir(), root])) {
    const path = join(dir, 'openedit.config.json');
    const { version, providers: tasks = {}, fallback: policy, ...sections } = readConfig(path);
    if (version !== undefined && version !== 1) throw new Error(path + ': expected version 1');
    for (const [key, name] of Object.entries(object(tasks, path + '.providers'))) {
      if (!Object.hasOwn(variables, key)) throw new Error(path + ': unknown task ' + key);
      providers[key as AITask] = providerName(name, path + '.providers.' + key);
    }
    if (policy !== undefined) fallback = parseFallback(policy, path + '.fallback');
    for (const [name, section] of Object.entries(sections)) {
      settings.set(providerName(name, path), object(section, path + '.' + name));
    }
  }
  for (const task of Object.keys(variables) as AITask[]) {
    const key = providerVariable(task);
    const source = env[key] !== undefined ? key : 'OPENEDIT_PROVIDER';
    if (env[source] !== undefined) providers[task] = providerName(env[source], source);
  }
  return { root, providers, fallback, settings };
}
