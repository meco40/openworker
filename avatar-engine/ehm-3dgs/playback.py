"""Offline playback from frozen model parameters and precomputed motion only."""

import hashlib
import time

import torch
from capture import MAX_FRAMES, MIN_HOLDOUT_FRAMES
from worker import digest, read_object


def _capture(function, *samples):
    """Fixed buffers for one immutable avatar and camera size. No pose cache."""
    stream = torch.cuda.Stream()
    stream.wait_stream(torch.cuda.current_stream())
    graph = torch.cuda.CUDAGraph()
    with torch.cuda.stream(stream):
        inputs = [value.clone() for value in samples]
        for _ in range(3):
            function(*inputs)
        with torch.cuda.graph(graph, stream=stream):
            result = function(*inputs)
    torch.cuda.current_stream().wait_stream(stream)

    def call(*args):
        for buffer, arg in zip(inputs, args, strict=True):
            buffer.copy_(arg)
        graph.replay()
        return result

    return call


@torch.inference_mode()
def frame_renderer(avatar, track, width, height):
    """A serial frame reader. Graphs cover fixed shapes, never tile binning."""

    def inputs(index):
        return tuple(
            track[key][index].cuda() for key in ("transforms", "pose", "intrinsics")
        )

    if avatar.neural:

        def geometry(transforms, pose):
            *params, rgb = avatar.deform(transforms, pose)
            return params, avatar.feature_colors(rgb)

        transforms, pose, intrinsics = inputs(0)
        deform = _capture(geometry, transforms, pose)
        first = avatar.splat(*deform(transforms, pose), intrinsics, width, height)
        anatomy = getattr(avatar.refiner, "anatomy", None)

        def extra(index):
            return (track["facePoints"][index].cuda(),) if "facePoints" in track else ()

        if anatomy is not None:

            def finish(features, alpha, tr, values, camera, *points):
                image = avatar.refiner(features, alpha)
                return anatomy(
                    image,
                    alpha,
                    avatar.means[: avatar.vertex_count],
                    tr,
                    values,
                    camera,
                    *points,
                )

            refine = _capture(finish, *first, transforms, pose, intrinsics, *extra(0))
        else:
            refine = _capture(avatar.refiner, *first)

    @torch.inference_mode()
    def render(index):
        transforms, pose, intrinsics = inputs(index)
        if avatar.neural:
            params, colors = deform(transforms, pose)
            projected = avatar.splat(params, colors, intrinsics, width, height)
            image = (
                refine(*projected, transforms, pose, intrinsics, *extra(index))
                if anatomy is not None
                else refine(*projected)
            )
        else:
            image, _ = avatar(transforms, pose, intrinsics, width, height)
        if not torch.isfinite(image).all():
            raise ValueError(f"Invalid rendered frame {index}")
        return (image.permute(1, 2, 0).clamp(0, 1) * 255).byte().contiguous().cpu()

    render(0)
    torch.cuda.synchronize()
    torch.cuda.reset_peak_memory_stats()
    return render


def scale_motion(motion, source_width, source_height, width, height):
    """Scale pixel coordinates without changing the tracked camera or poses."""
    if (
        any(
            type(v) is not int or v <= 0
            for v in (source_width, source_height, width, height)
        )
        or width > source_width
        or height > source_height
        or width * source_height != height * source_width
    ):
        raise ValueError("Invalid motion dimensions or aspect ratio")
    if (source_width, source_height) == (width, height):
        return motion
    intrinsics = motion["intrinsics"].clone()
    intrinsics[:, :2] *= width / source_width
    return motion | {"intrinsics": intrinsics}


def load_motion(root, tracks, persona):
    """Bind the camera, poses and sealed parameter set before any evaluation."""
    from reload_avatar import load_avatar
    from training import _TRACK, _load, validate_track

    package = root / "avatar.bcgs"
    avatar = load_avatar(package, persona)
    config = read_object(package / "calibration.json")
    report = read_object(package / "report.json")
    if digest(tracks / "tracks.json") != config["tracksSha256"]:
        raise ValueError("This motion does not match the saved calibration")
    info = read_object(tracks / "tracks.json")
    record = info["clips"]["holdout"]
    if (
        info["captureSha256"] != report["captureSha256"]
        or record["sourceSha256"] != report["holdoutSha256"]
        or info["synthetic"] is not False
    ):
        raise ValueError("Mismatched motion sources")
    frames, width, height = (report[key] for key in ("frames", "width", "height"))
    if not (
        type(frames) is int
        and MIN_HOLDOUT_FRAMES <= frames <= MAX_FRAMES
        and all(type(v) is int and 1 <= v <= 4096 for v in (width, height))
        and width * height <= 4096 * 2160
    ):
        raise ValueError("Invalid playback size")
    motion = _load(tracks / "holdout.safetensors", record["sha256"], _TRACK)
    validate_track(
        motion, frames, int(avatar.anchors.max()) + 1, config["poseDim"], holdout=True
    )
    if "sourceWidth" in config or "sourceHeight" in config:
        motion = scale_motion(
            motion, config.get("sourceWidth"), config.get("sourceHeight"), width, height
        )
    if "faceMotionSha256" in config:
        from anatomy import load_face_motion

        if not hasattr(avatar.refiner, "anatomy"):
            raise ValueError("Unexpected facial motion")
        motion["facePoints"] = load_face_motion(
            root / "face-motion.safetensors", config["faceMotionSha256"], report
        )
    return avatar, motion, config, report, info


def replay(root, tracks, persona):
    """Read the entire motion again. Never read the capture or train a parameter."""
    avatar, motion, config, report, _ = load_motion(root, tracks, persona)
    frames, width, height = (report[key] for key in ("frames", "width", "height"))
    avatar.cuda()
    if avatar.neural:
        avatar.refiner.prepare_inference()
    render = frame_renderer(avatar, motion, width, height)
    elapsed = 0
    hashes = hashlib.sha256()
    for i in range(frames):
        start = time.perf_counter_ns()
        pixels = render(i)
        elapsed += time.perf_counter_ns() - start
        hashes.update(memoryview(pixels.numpy()).cast("B"))
    expected = config.get("rawRgbSha256")
    from quality_gate import report_digest

    return {
        "reportSha256": report_digest(report),
        "frames": frames,
        "width": width,
        "height": height,
        "gpu": torch.cuda.get_device_name(),
        "fps": frames * 1e9 / elapsed,
        "peakVramBytes": torch.cuda.max_memory_reserved(),
        "rawRgbSha256": hashes.hexdigest(),
        "matchesOriginal": hashes.hexdigest() == expected if expected else None,
    }
