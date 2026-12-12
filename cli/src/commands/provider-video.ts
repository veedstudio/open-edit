import { parseUsage, type Usage } from '../args.ts';
import { createProviderRegistry } from '../providers/builtins.ts';
import type { ImageInput } from '../providers/types.ts';

const flags = {
  provider: { type: 'string', value: '<provider>', help: 'Override the configured generation provider' },
  image: { type: 'string', value: '<file|url>', help: 'Input image' },
  out: { type: 'string', value: '<path>', help: 'Output video file' },
} as const;

function image(ref: string): ImageInput {
  return /^https?:\/\//i.test(ref) ? { kind: 'url', url: ref } : { kind: 'file', path: ref };
}

export const videoUsage = {
  summary: 'Generate video from a prompt or image using a configured API (provider charges may apply)',
  positionals: '[prompt]', flags,
} satisfies Usage;

export async function video(argv: string[]) {
  const { values, positionals } = parseUsage('generate-video', videoUsage, argv);
  if (!values.out || (!values.image && !positionals[0]) || positionals.length > 1) {
    throw new Error('Use generate-video "prompt" [--image file] --out clip.mp4');
  }
  const input = { outputPath: values.out, prompt: positionals[0], image: values.image ? image(values.image) : undefined };
  const { provider } = await createProviderRegistry().resolve({ task: 'generateVideo', input }, values.provider);
  console.log((await provider.generateVideo(input)).videoPath);
  return 0;
}

export const headUsage = {
  summary: 'Animate an image with speech using a configured API (provider charges may apply)',
  positionals: '[text]', flags: {
    ...flags, audio: { type: 'string', value: '<file>', help: 'Use recorded audio instead of text' },
    voice: { type: 'string', value: '<id>', help: 'Voice for text input' },
  },
} satisfies Usage;

export async function head(argv: string[]) {
  const { values, positionals } = parseUsage('talking-head', headUsage, argv);
  if (!values.image || !values.out || !!values.audio === !!positionals[0] || positionals.length > 1 || (values.audio && values.voice)) {
    throw new Error('Use talking-head --image file ("text" | --audio file) --out clip.mp4');
  }
  const input = { outputPath: values.out, image: image(values.image),
    ...(values.audio ? { audioPath: values.audio } : { text: positionals[0], voiceId: values.voice }) };
  const { provider } = await createProviderRegistry().resolve({ task: 'talkingHead', input }, values.provider);
  if (provider.name === 'veed') throw new Error('Use openedit generate to review and approve the VEED Fabric quote.');
  console.log((await provider.talkingHead(input)).videoPath);
  return 0;
}
