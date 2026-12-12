from importlib.util import find_spec
from pathlib import Path
import subprocess
import json

from media import run as command


def check(options):
    if options.get("engine", "rembg") != "rembg":
        raise ValueError("Set removeBackground.engine to rembg")
    if any(find_spec(m) is None for m in ("rembg", "PIL", "onnxruntime")):
        raise ValueError('Run uv pip install "rembg[cpu]" pillow')


def run(data, options):
    from PIL import Image
    from rembg import new_session, remove

    source, target = data["inputPath"], data["outputPath"]
    model = data.get("model") or options.get("model", "u2net")
    session = new_session(model)

    def cut(image):
        return remove(image, session=session, only_mask=data.get("maskOnly", False))

    if Path(target).suffix.lower() == ".png":
        with Image.open(source) as image:
            cut(image.convert("RGB")).save(target)
        return {"kind": "image", "model": model}

    # One model session and one frame in memory. Preserve optional audio.
    info = command([options["ffprobe"], "-v", "error", "-select_streams", "v:0",
                    "-show_entries", "stream=width,height,avg_frame_rate:stream_side_data=rotation",
                    "-of", "json", source])
    stream = json.loads(info)["streams"][0]
    width, height, rate = stream["width"], stream["height"], stream["avg_frame_rate"]
    if any(abs(item.get("rotation", 0)) == 90 for item in stream.get("side_data_list", [])):
        width, height = height, width
    size = width, height
    length = size[0] * size[1] * 3
    base = [options["ffmpeg"], "-nostdin", "-v", "error"]
    decode = base + ["-i", source, "-map", "0:v:0", "-vf", f"fps={rate},scale={width}:{height}",
                     "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]
    encode = base + ["-f", "rawvideo", "-pix_fmt", "rgba", "-s", f"{width}x{height}",
                     "-r", rate, "-i", "-", "-i", source, "-map", "0:v", "-map", "1:a?",
                     "-c:a", "libopus", "-c:v", "libvpx-vp9", "-auto-alt-ref", "0",
                     "-pix_fmt", "yuva420p", target]
    with subprocess.Popen(decode, stdout=subprocess.PIPE) as reader, \
            subprocess.Popen(encode, stdin=subprocess.PIPE) as writer:
        try:
            while frame := reader.stdout.read(length):
                image = Image.frombytes("RGB", size, frame)
                writer.stdin.write(cut(image).convert("RGBA").tobytes())
            writer.stdin.close()
            if reader.wait() or writer.wait():
                raise RuntimeError("Video conversion failed. Check FFmpeg VP9 and Opus support.")
        finally:
            for process in (reader, writer):
                if process.poll() is None:
                    process.kill()
    return {"kind": "video", "model": model}
