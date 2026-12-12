import subprocess


def run(args, **kwargs):
    process = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, **kwargs)
    if process.returncode:
        detail = (process.stderr or process.stdout).decode(errors="replace").strip()
        raise RuntimeError(detail.splitlines()[-1][:500] if detail else f"{args[0]} failed")
    return process.stdout


def ffmpeg(options, *args, **kwargs):
    return run([options["ffmpeg"], "-nostdin", "-v", "error", *args], **kwargs)
