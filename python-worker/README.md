# OpenEdit local Python worker

Use Python 3.10+ with FFmpeg and ffprobe on PATH. The commands below run
from the checkout after `npm run build`. Activate a virtual environment or set
`OPENEDIT_PYTHON` to its interpreter. Install only the engines you need.

```sh
uv venv --python 3.11 .venv
. .venv/bin/activate
uv pip install kokoro soundfile
uv pip install 'rembg[cpu]' pillow
node cli/dist/cli.js install-whisperx
```

For Kokoro install espeak-ng on the system and add `uv pip install 'misaki[ja]'`
for Japanese. For WhisperX use `WHISPERX_BIN` if the installed executable is
outside PATH. The first model run may download weights. Preload the models
before disconnecting. The worker processes media locally. To prevent cloud
fallback leave both fallback permissions disabled.

Set `providers.transcribe`, `providers.tts`, `providers.removeBackground` or
`providers.cleanAudio` to `local-python` in openedit.config.json. See
openedit.config.example.json. Only use trusted configuration, since
`local-python.python` selects the interpreter. The environment variable
`OPENEDIT_PYTHON` takes precedence.

```sh
node cli/dist/cli.js transcribe clip.mp4 --provider local-python --language ja
node cli/dist/cli.js tts "こんにちは" --language ja --voice jf_alpha --out speech.wav
node cli/dist/cli.js clean-audio speech.wav --out clean.wav
node cli/dist/cli.js background-removal clip.mp4 --provider local-python --out subject.webm
node cli/dist/cli.js background-removal photo.jpg --provider local-python --out subject.png
```

Speech and cleanup default to local execution. Kokoro defaults to American
English. Set `"local-python": {"tts": {"engine": "flite"}}` for English
speech with FFmpeg built with libflite and no Python packages. Register
other speech functions in `tts.ENGINES` and add their dependency checks.
Background removal emits PNG for stills and VP9 WebM for videos. Video is
sampled at its average frame rate. Use `--mask-only` for a grayscale matte.

The bridge writes one UTF-8 JSON object to stdin. Version 1 takes `task`,
`options` and `input` or `probe: true`. The response is either
`{"ok":true,"result":{...}}` or `{"ok":false,"message":"..."}`.
Engines expose `check(options)` and `run(data, options)` independently
of the process entry point. Probes check installed dependencies without
loading model weights.
