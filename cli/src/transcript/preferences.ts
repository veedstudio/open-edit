import { readFile, writeFile } from 'node:fs/promises';
import { prefsPath } from '../config.ts';

export const PROVIDERS = ['veed', 'whisperx', 'custom'] as const;
export type Provider = (typeof PROVIDERS)[number];

export interface Prefs {
  provider: Provider;
  model?: string;
}

/**
 * What the prefs file holds when it yields no provider. Only `absent` is a choice never made: an `unreadable` or
 * `damaged` file may hide one the user already made, so neither may send them back to the question.
 */
export type PrefsFailure = { prefs?: undefined; state: 'absent' | 'unreadable' | 'damaged'; reason: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// Never a crash: the reason is returned so it can be said out loud rather than guessed at.
export async function readPrefs(path = prefsPath()): Promise<{ prefs: Prefs } | PrefsFailure> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT'
      ? { state: 'absent', reason: `${path} does not exist` }
      : { state: 'unreadable', reason: `${path} could not be read (${code ?? (error as Error).message})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: 'damaged', reason: `${path} is not valid JSON` };
  }
  if (!isRecord(parsed) || (parsed.transcription !== undefined && !isRecord(parsed.transcription))) {
    return { state: 'damaged', reason: `${path} is not a { "transcription": { "provider": ... } } record` };
  }
  const t = parsed.transcription as { provider?: unknown; model?: unknown } | undefined;
  const provider = t?.provider;
  if (provider === undefined) return { state: 'absent', reason: `${path} records no provider` };
  if (typeof provider !== 'string' || !(PROVIDERS as readonly string[]).includes(provider)) {
    return { state: 'damaged', reason: `${path} records the provider ${JSON.stringify(provider)}, not one of ${PROVIDERS.join(', ')}` };
  }
  const model = typeof t?.model === 'string' && t.model.trim() !== '' ? t.model : undefined;
  return { prefs: { provider: provider as Provider, model } };
}

export async function writePrefs(prefs: Prefs, path = prefsPath()): Promise<void> {
  await writeFile(path, `${JSON.stringify({ transcription: prefs }, null, 2)}\n`);
}
