from media import ffmpeg


def check(options):
    if options.get("engine", "ffmpeg") != "ffmpeg" or options.get("filter", "afftdn") != "afftdn":
        raise ValueError("Use cleanAudio.engine=ffmpeg and filter=afftdn")


def run(data, options):
    ffmpeg(options, "-i", data["audioPath"], "-map", "0:a:0",
           "-af", "afftdn", data["outputPath"])
    return {"model": "afftdn"}
