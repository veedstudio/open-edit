import type { SpeakersFile } from '../faces/speakers.ts';
import type { Transcript } from '../transcript/transcript-types.ts';

/** Paths name local files. Times and durations are in seconds. */
export interface ProviderInput {
  model?: string;
  workspaceId?: string;
  /** A stable directory for the run's job ledger and approval records. */
  runDir?: string;
  /** Cancelling a wait does not establish that a remote job was cancelled. */
  signal?: AbortSignal;
}

export interface ProviderCost {
  amount: number;
  /** The billing unit, e.g. USD or the provider's workspace credits. */
  currency: string;
}

export interface ProviderResult {
  /** The provider that actually handled the request, including after fallback. */
  provider: string;
  model?: string;
  requestId?: string;
  /** Actual charge only. An unknown charge is distinct from a zero charge. */
  cost?: ProviderCost | null;
  warnings?: readonly string[];
}

export interface TranscribeInput extends ProviderInput {
  /** An audio file or a video containing the speech track. */
  audioPath: string;
  language?: string;
}

export interface TranscribeOutput extends ProviderResult {
  /** Write only this value to transcript.json. Both existing mappers supply timed words. */
  transcript: Transcript;
  /** Only present when the provider retained the original response separately. */
  rawJsonPath?: string;
  /** Counts reported by the word alignment mapper, when available. */
  interpolated?: number;
  reordered?: number;
}

export interface TTSInput extends ProviderInput {
  text: string;
  voiceId?: string;
  language?: string;
  outputPath: string;
}

export interface AudioOutput extends ProviderResult {
  audioPath: string;
  durationSec: number;
}

export type TTSOutput = AudioOutput;

export interface CleanAudioInput extends ProviderInput {
  audioPath: string;
  outputPath: string;
}

export type CleanAudioOutput = AudioOutput;

export interface RemoveBgInput extends ProviderInput {
  inputPath: string;
  outputPath: string;
  maskOnly?: boolean;
  refineForegroundEdges?: boolean;
}

export type RemoveBgOutput = ProviderResult & {
  /** The actual file, whose extension may differ from the requested one. */
  outputPath: string;
  mode: 'alpha' | 'mask';
} & (
  | { kind: 'image' }
  | { kind: 'video'; fps: number; durationSec: number }
);

export interface VideoOutput extends ProviderResult {
  videoPath: string;
  durationSec: number;
}

export interface LipSyncInput extends ProviderInput {
  videoPath: string;
  audioPath: string;
  outputPath: string;
}

export type LipSyncOutput = VideoOutput;

export type ImageInput = { kind: 'file'; path: string } | { kind: 'url'; url: string };

export type GenerateVideoInput = ProviderInput & {
  outputPath: string;
  durationSec?: number;
} & (
  | { prompt: string; image?: ImageInput }
  | { prompt?: string; image: ImageInput }
);

export type GenerateVideoOutput = VideoOutput;

export type TalkingHeadInput = ProviderInput & {
  image: ImageInput | { kind: 'character'; id: string };
  outputPath: string;
} & (
  | { text: string; voiceId?: string; language?: string; audioPath?: never }
  | { audioPath: string; text?: never; voiceId?: never }
);

export type TalkingHeadOutput = VideoOutput;

export interface AnalyzeSpeakersInput extends ProviderInput {
  videoPath: string;
}

export interface AnalyzeSpeakersOutput extends ProviderResult {
  speakers: SpeakersFile;
}

export interface EraseObjectInput extends ProviderInput {
  videoPath: string;
  prompt: string;
  outputPath: string;
}

export type EraseObjectOutput = VideoOutput;

/** The method names are also the task identifiers used in configuration. */
interface ProviderMethods {
  transcribe: (input: TranscribeInput) => Promise<TranscribeOutput>;
  tts: (input: TTSInput) => Promise<TTSOutput>;
  removeBackground: (input: RemoveBgInput) => Promise<RemoveBgOutput>;
  lipsync: (input: LipSyncInput) => Promise<LipSyncOutput>;
  cleanAudio: (input: CleanAudioInput) => Promise<CleanAudioOutput>;
  generateVideo: (input: GenerateVideoInput) => Promise<GenerateVideoOutput>;
  talkingHead: (input: TalkingHeadInput) => Promise<TalkingHeadOutput>;
  analyzeSpeakers: (input: AnalyzeSpeakersInput) => Promise<AnalyzeSpeakersOutput>;
  eraseObject: (input: EraseObjectInput) => Promise<EraseObjectOutput>;
}

export type AITask = keyof ProviderMethods;
export type TaskInput<T extends AITask> = Parameters<ProviderMethods[T]>[0];
export type TaskOutput<T extends AITask> = Awaited<ReturnType<ProviderMethods[T]>>;

/** Keep the task and its input paired when narrowing an estimate request. */
export type TaskRequest = {
  [T in AITask]: { task: T; input: TaskInput<T> }
}[AITask];

export type ProviderDiagnosis =
  | { available: true }
  | { available: false; reason: string; remedy: string };

export interface ProviderEstimate {
  /** Include third-party storage as well as the inference service. Empty for local work. */
  sendsDataTo: readonly string[];
  /** Null means the price cannot be determined in advance. */
  cost: ProviderCost | null;
  /** For example, a per-second rate when the output duration is unknown. */
  note?: string;
}

/** A provider can implement any subset of the tasks. Probes and estimates must
 * never upload the input or submit a job. Missing estimates do not imply free execution. */
export interface AIProvider extends Partial<ProviderMethods> {
  readonly name: string;
  readonly capabilities: readonly AITask[];
  isAvailable(task?: AITask): Promise<boolean>;
  diagnose?(task: AITask): Promise<ProviderDiagnosis>;
  estimate?(request: TaskRequest): Promise<ProviderEstimate>;
}

/** Use at registration to require an implementation for each advertised task. */
export type ProviderFor<T extends AITask> = AIProvider & Pick<ProviderMethods, T> & {
  readonly capabilities: readonly T[];
};
