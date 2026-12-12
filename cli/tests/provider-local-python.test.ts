import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { FFMPEG, packageRoot } from '../src/config.ts';
import { LocalPythonProvider } from '../src/providers/local-python.ts';
import { alphaInput } from '../src/probe.ts';

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'open edit worker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function cli(root: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return execFileSync(process.execPath, ['--import', 'tsx', join(packageRoot(), 'cli/src/cli.ts'), ...args], {
    encoding: 'utf8', env: { ...process.env, OPEN_EDIT_ROOT: root, NO_UPDATE_NOTIFIER: '1', ...env },
  });
}

test('clean-audio uses real FFmpeg, preserves its source and rejects overwriting it', async t => {
  const root = workspace(t);
  const audioPath = join(root, 'noisy.wav');
  const outputPath = join(root, 'clean.wav');
  execFileSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=d=1', audioPath]);
  const original = readFileSync(audioPath);
  const provider = new LocalPythonProvider();
  assert.ok(await provider.isAvailable('cleanAudio'));
  const result = await provider.cleanAudio({ audioPath, outputPath });
  assert.equal(result.durationSec, 1);
  assert.notDeepEqual(readFileSync(outputPath), original);
  await assert.rejects(provider.cleanAudio({ audioPath, outputPath: audioPath }), /different from the input/);
  assert.deepEqual(readFileSync(audioPath), original);
});

test('Flite TTS and noise reduction work through CLI configuration without a VEED login', t => {
  if (!execFileSync(FFMPEG, ['-filters'], { stdio: ['ignore', 'pipe', 'ignore'] }).includes(' flite ')) return t.skip('FFmpeg lacks libflite');
  const root = workspace(t);
  writeFileSync(join(root, 'openedit.config.json'), JSON.stringify({ 'local-python': { tts: { engine: 'flite' } } }));
  const speech = join(root, 'voice.wav');
  const clean = join(root, 'clean.wav');
  cli(root, ['tts', 'Hello, Open Edit!', '--out', speech], { OPENEDIT_PROVIDER_TTS: 'local-python' });
  cli(root, ['clean-audio', speech, '--out', clean, '--provider', 'local-python']);
  assert.ok(readFileSync(clean).length > 1000);
});

test('missing interpreter, unsupported task and cancellation are actionable', async () => {
  const provider = new LocalPythonProvider({ python: 'openedit-missing-python' });
  assert.equal(await provider.isAvailable('lipsync'), false);
  const d = await provider.diagnose('tts');
  assert.ok(!d.available && d.remedy.includes('OPENEDIT_PYTHON'));
  await assert.rejects(provider.tts({ text: 'x', outputPath: 'x.wav', signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('WhisperX worker receives mono audio, language and model, then writes timed words through the mapper', t => {
  if (process.platform === 'win32') return t.skip('POSIX executable fixture');
  const root = workspace(t);
  const clip = join(root, 'speech.wav');
  execFileSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=1', clip]);
  const stub = join(root, 'whisperx');
  writeFileSync(stub, `#!/usr/bin/env python3
import wave, sys, pathlib, json
args = sys.argv
with wave.open(args[1]) as f:
    assert f.getframerate() == 16000 and f.getnchannels() == 1
assert args[args.index('--language')+1] == 'ja'
assert args[args.index('--model')+1] == 'small'
pathlib.Path(args[args.index('--output_dir')+1], 'audio.json').write_text(json.dumps({"words":[{"word":"こんにちは","start":0,"end":1}]}))
`, { mode: 0o755 });
  cli(root, ['transcribe', clip, '--provider', 'local-python', '--language', 'ja', '--model', 'small.en'], { WHISPERX_BIN: stub });
  const transcript = JSON.parse(readFileSync(join(root, 'runs/speech/transcript.json'), 'utf8'));
  assert.deepEqual(transcript.chunks[0].words, [{ text: 'こんにちは', timestamp: [0, 1] }]);
});

test('rembg adapter writes PNG and VP9 alpha with one session per clip', async t => {
  if (spawnSync('python3', ['-c', 'import PIL']).status !== 0) return t.skip('Pillow unavailable');
  const root = workspace(t);
  const clip = join(root, 'clip.mp4');
  const image = join(root, 'frame.png');
  execFileSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:r=10:d=1', clip]);
  execFileSync(FFMPEG, ['-v', 'error', '-i', clip, '-frames:v', '1', image]);
  writeFileSync(join(root, 'onnxruntime.py'), '');
  writeFileSync(join(root, 'rembg.py'), `from PIL import Image
def new_session(model):
    print("loading", model)
    return model
def remove(image, session, only_mask):
    assert session == 'u2net'
    mask = Image.new('L', image.size, 128)
    image.putalpha(mask)
    return mask if only_mask else image
`);
  const env = { PYTHONPATH: root, OPENEDIT_PROVIDER_REMOVE_BACKGROUND: 'local-python' };
  cli(root, ['background-removal', image, '--out', join(root, 'still.png')], env);
  assert.ok(alphaInput(join(root, 'still.png')));
  cli(root, ['background-removal', clip, '--out', join(root, 'cut.webm')], env);
  assert.ok(alphaInput(join(root, 'cut.webm')));
  // A render that asks for a speaker cut-out must not probe fal on the local route.
  const program = `
    import { probeFootage } from './cli/src/render/footage.ts';
    import { cutoutFor } from './cli/src/render/speaker-cutout.ts';
    const got = await cutoutFor(probeFootage(process.argv[1]), [{ from: 0, to: 10 }], () => {}, {
      route() { throw new Error('unexpected fal access'); },
    });
    if ('none' in got) throw new Error(got.none);
  `;
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program, clip], {
    cwd: packageRoot(), env: { ...process.env, ...env, OPEN_EDIT_ROOT: root },
  });
});

test('Kokoro adapter maps Japanese and joins every generated chunk before encoding', t => {
  const root = workspace(t);
  writeFileSync(join(root, 'kokoro.py'), `class Chunk:
    def cpu(self):
        return self
    def numpy(self):
        return bytes(24000)
class KPipeline:
    def __init__(self, lang_code, device):
        assert lang_code == 'j'
    def __call__(self, text, voice):
        assert text == 'こんにちは' and voice == 'jf_alpha'
        yield None, None, Chunk()
        yield None, None, Chunk()
`);
  writeFileSync(join(root, 'soundfile.py'), `import wave
class SoundFile:
    def __init__(self, file, mode, samplerate, channels):
        self.audio = wave.open(file, 'wb')
        self.audio.setparams((channels, 2, samplerate, 0, 'NONE', 'NONE'))
    def __enter__(self):
        return self
    def write(self, data):
        self.audio.writeframes(data)
    def tell(self):
        return self.audio.tell()
    def __exit__(self, *args):
        self.audio.close()
`);
  const output = join(root, 'out.wav');
  cli(root, ['tts', 'こんにちは', '--language', 'ja', '--out', output, '--provider', 'local-python'], { PYTHONPATH: root });
  assert.equal(readFileSync(output).length >= 48000, true);
});
