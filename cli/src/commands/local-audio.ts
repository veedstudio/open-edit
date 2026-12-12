import { parseUsage, type Usage } from '../args.ts';
import { createProviderRegistry } from '../providers/builtins.ts';

const flags = {
  provider: { type: 'string', value: '<provider>', help: 'Override the configured provider (default local-python)' },
  out: { type: 'string', value: '<path>', help: 'Destination audio file, e.g. output.wav' },
} as const;

export const ttsUsage = {
  summary: 'Synthesize speech from text', positionals: '<text>',
  flags: { ...flags, voice: { type: 'string', value: '<voice>', help: 'Voice identifier' },
    language: { type: 'string', value: '<language>', help: 'Speech language' } },
} satisfies Usage;

export const cleanUsage = {
  summary: 'Reduce background noise in audio', positionals: '<audio>', flags,
} satisfies Usage;

export async function tts(argv: string[]) {
  const { values, positionals } = parseUsage('tts', ttsUsage, argv);
  if (!values.out || positionals.length !== 1) throw new Error('Use tts "text" --out speech.wav');
  const registry = createProviderRegistry();
  registry.config.providers.tts ??= 'local-python';
  const input = { text: positionals[0], outputPath: values.out, voiceId: values.voice, language: values.language };
  const { provider } = await registry.resolve({ task: 'tts', input }, values.provider);
  console.log((await provider.tts(input)).audioPath);
  return 0;
}

export async function cleanAudio(argv: string[]) {
  const { values, positionals } = parseUsage('clean-audio', cleanUsage, argv);
  if (!values.out || positionals.length !== 1) throw new Error('Use clean-audio input.wav --out cleaned.wav');
  const registry = createProviderRegistry();
  registry.config.providers.cleanAudio ??= 'local-python';
  const input = { audioPath: positionals[0], outputPath: values.out };
  const { provider } = await registry.resolve({ task: 'cleanAudio', input }, values.provider);
  console.log((await provider.cleanAudio(input)).audioPath);
  return 0;
}
