import json
from pathlib import Path
import shutil
import tempfile

import media


def check(options):
    if options.get("engine", "whisperx") != "whisperx":
        raise ValueError("Set transcribe.engine to whisperx")
    if not shutil.which(options["whisperx"]):
        import sys
        executable = Path(sys.executable).parent / ("whisperx.exe" if sys.platform == "win32" else "whisperx")
        if options["whisperx"] == "whisperx" and executable.is_file():
            options["whisperx"] = str(executable)
            return
        raise ValueError("Run openedit install-whisperx or set WHISPERX_BIN")


def run(data, options):
    with tempfile.TemporaryDirectory() as folder:
        audio = Path(folder) / "audio.wav"
        media.ffmpeg(options, "-i", data["audioPath"], "-vn", "-ac", "1",
                     "-ar", "16000", "-c:a", "pcm_s16le", str(audio))
        args = [options["whisperx"], str(audio), "--model", data["model"],
                "--device", "cpu" if options["device"] == "auto" else options["device"], "--compute_type", options["compute"],
                "--output_format", "json", "--output_dir", folder]
        if data.get("language"):
            args.extend(["--language", data["language"]])
        media.run(args)
        return json.loads(audio.with_suffix(".json").read_text(encoding="utf8"))
