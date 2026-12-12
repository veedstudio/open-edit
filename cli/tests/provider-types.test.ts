import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProviderFor, TaskInput, TaskOutput, TaskRequest } from '../src/providers/types.ts';
import { readTranscriptJson } from '../src/transcript/read-transcript.ts';
import { mapWhisperTranscript } from '../src/transcript/whisper-mapper.ts';
import { mapVeedTranscript } from '../src/veed/transcript-mapper.ts';

// Checked by typecheck:cli. These should remain invalid even as new providers are added.
type Reject<T extends false> = T;
type MissingHandler = Reject<Omit<ProviderFor<'tts'>, 'tts'> extends ProviderFor<'tts'> ? true : false>;
type WrongEstimate = Reject<{ task: 'tts'; input: TaskInput<'lipsync'> } extends TaskRequest ? true : false>;
type MissingDuration = Reject<{ provider: string; audioPath: string } extends TaskOutput<'tts'> ? true : false>;
type UntimedWords = Reject<{
  provider: string;
  transcript: { text: string; chunks: { text: string; timestamp: [number, number]; words: { text: string }[] }[] };
} extends TaskOutput<'transcribe'> ? true : false>;
type AmbiguousSpeech = Reject<{
  image: { kind: 'file'; path: string };
  outputPath: string;
  text: string;
  audioPath: string;
} extends TaskInput<'talkingHead'> ? true : false>;

test('transcription providers hand both existing mapper results directly to the transcript reader', async () => {
  const providers: ProviderFor<'transcribe'>[] = [
    {
      name: 'mock-veed',
      capabilities: ['transcribe'],
      async isAvailable() { return true; },
      async transcribe() {
        const transcript = mapVeedTranscript({
          cue: { from: 0, to: 1, words: [{ value: 'hello', from: 0.1, to: 0.8 }] },
        });
        return { provider: this.name, transcript };
      },
    },
    {
      name: 'mock-whisper',
      capabilities: ['transcribe'],
      async isAvailable() { return true; },
      async transcribe() {
        const { transcript } = mapWhisperTranscript({ words: [{ word: 'hello', start: 0.1, end: 0.8 }] });
        return { provider: this.name, transcript, rawJsonPath: 'whisper.json' };
      },
    },
  ];

  for (const provider of providers) {
    const result = await provider.transcribe({ audioPath: 'speech.wav' });
    const read = readTranscriptJson(result.transcript, 'transcript.json');
    assert.equal(read.mapped, false);
    assert.deepEqual(read.transcript.chunks[0].words, [{ text: 'hello', timestamp: [0.1, 0.8] }]);
  }
});
