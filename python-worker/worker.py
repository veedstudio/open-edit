"""One JSON request per process. Engine modules can also be called directly."""
import contextlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

import clean_audio
import remove_bg
import transcribe
import tts

TASKS = {"tts": tts, "cleanAudio": clean_audio, "removeBackground": remove_bg,
         "transcribe": transcribe}


def handle(request):
    if request.get("version") != 1 or request.get("task") not in TASKS:
        raise ValueError("Expected protocol version 1 and a supported task")
    if sys.version_info < (3, 10):
        raise ValueError("Set OPENEDIT_PYTHON to Python 3.10 or newer")
    module = TASKS[request["task"]]
    options = request["options"]
    for tool in ("ffmpeg", "ffprobe"):
        if not shutil.which(options[tool]):
            raise ValueError(f"Install FFmpeg or set OPENEDIT_{tool.upper()}")
    module.check(options)
    if request.get("probe"):
        return {}
    data = request["input"]
    if module is transcribe:
        return module.run(data, options)
    # Publish only complete outputs. Keep temporary files on the same filesystem.
    target = Path(data["outputPath"]).resolve()
    source = data.get("audioPath") or data.get("inputPath")
    if source and target == Path(source).resolve():
        raise ValueError("Choose an output path different from the input")
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as folder:
        tmp = Path(folder) / ("result" + target.suffix)
        result = module.run({**data, "outputPath": str(tmp)}, options)
        if not tmp.stat().st_size:
            raise ValueError("The engine wrote an empty output")
        os.replace(tmp, target)
        return result


if __name__ == "__main__":
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = handle(json.load(sys.stdin))
        reply = {"ok": True, "result": result}
    except ModuleNotFoundError as error:
        package = {"PIL": "pillow", "misaki": "misaki[ja]"}.get(error.name, error.name)
        reply = {"ok": False, "message": f"Missing {error.name}. Run uv pip install '{package}'"}
    except Exception as error:
        reply = {"ok": False, "message": str(error) or type(error).__name__}
    print(json.dumps(reply))
    sys.exit(0 if reply["ok"] else 1)
