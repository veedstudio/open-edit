from importlib.util import find_spec
from pathlib import Path
import tempfile

from media import ffmpeg


def kokoro(data, options):
    import soundfile
    from kokoro import KPipeline

    lang = data.get("language") or options.get("language", "a")
    lang = {"en": "a", "ja": "j", "zh": "z"}.get(lang, lang)
    voice = data.get("voiceId") or options.get("voiceId") or {"a": "af_heart", "j": "jf_alpha"}.get(lang)
    if not voice:
        raise ValueError("Specify a Kokoro voice with --voice")
    pipeline = KPipeline(lang_code=lang, device=None if options["device"] == "auto" else options["device"])
    with tempfile.TemporaryDirectory() as folder:
        wave = str(Path(folder) / "speech.wav")
        with soundfile.SoundFile(wave, "w", samplerate=24000, channels=1) as output:
            for _, _, audio in pipeline(data["text"], voice=voice):
                output.write(audio.cpu().numpy() if hasattr(audio, "cpu") else audio)
            if not output.tell():
                raise ValueError("Kokoro returned no audio")
        ffmpeg(options, "-i", wave, data["outputPath"])


def flite(data, options):
    voice = data.get("voiceId") or options.get("voiceId", "slt")
    if voice not in ("awb", "kal", "kal16", "rms", "slt"):
        raise ValueError("Choose a Flite voice: awb, kal, kal16, rms, slt")
    if data.get("language") and not data["language"].startswith("en"):
        raise ValueError("Flite supports English. Select Kokoro for other languages.")
    with tempfile.TemporaryDirectory() as folder:
        Path(folder, "speech.txt").write_text(data["text"], encoding="utf8")
        ffmpeg(options, "-f", "lavfi", "-i", f"flite=textfile=speech.txt:voice={voice}",
               data["outputPath"], cwd=folder)


ENGINES = {"kokoro": kokoro, "flite": flite}


def check(options):
    engine = options.get("engine", "kokoro")
    if engine not in ENGINES:
        raise ValueError("Choose tts.engine from " + ", ".join(ENGINES))
    if engine == "kokoro" and any(find_spec(m) is None for m in ("kokoro", "soundfile")):
        raise ValueError("Run uv pip install kokoro soundfile and install espeak-ng")
    if engine == "flite" and b" flite " not in ffmpeg(options, "-filters"):
        raise ValueError("Install FFmpeg with libflite or select Kokoro")


def run(data, options):
    if not data["text"].strip():
        raise ValueError("Supply non-empty text")
    engine = options.get("engine", "kokoro")
    ENGINES[engine](data, options)
    return {"model": engine}
