"""Camera-free speech for the local Studio v2 Gaussian avatar."""

import argparse
import json
import os
import subprocess as sp
import sys
import time
from pathlib import Path

import cv2 as cv
import numpy as np
import torch
from safetensors import safe_open

from actor_gnm import ExpressionPose, ExpressionRenderer
from landmark_fit import marker_binding
from live_gnm import load_weights, pump
from live_shell import project_points, tensor
from rig_motion import _poses
from speech_motion import (
    MAX_PACKET,
    SHAPES,
    STEP,
    WINDOW,
    AudioModel,
    Microphone,
    audio_frames,
    conversation,
    marked_frames,
)
from turn_gnm import (
    MotionGuide,
    TurnRig,
    rgb8,
    sample_index,
    smooth,
    upscale,
    yaw_signal,
)

# Mean inner-lip gap in pixels for the Studio v2 visemes, smile and blink.
LIP_GAP = np.float32([0.3, 18.9, 14.4, 11.8, 16.9, 4.2, 8.5, 12, 3, 11.6, 0.4, 18, 0])


def profile_cue(cue, yaw):
    # Limit jaw overshoot at oblique angles without widening closed lips.
    amount = 0.07 * min(1.0, abs(yaw) * 1.6) * min(1.0, float(cue @ LIP_GAP) / 16) ** 2
    return (1 - amount) * cue + amount * SHAPES[0]


def voice_basis(data, code):
    if (
        set(data) != {"shape", "offset", "binding"}
        or data["binding"].dtype != torch.uint8
        or not np.array_equal(data["binding"], marker_binding(code))
        or any(
            data[k].shape != (len(SHAPES), n)
            or data[k].dtype != torch.float32
            or data[k][0].count_nonzero()
            or data[k].abs().max() > limit
            for k, n, limit in (("shape", 53463, 0.06), ("offset", 956, 70))
        )
    ):
        raise ValueError("Invalid GNM voice calibration")
    return data["shape"].numpy(), data["offset"].numpy()


def blink(t):
    # Rapid closure, slower release and an occasional double blink.
    t %= 20.4
    for s in (1.71, 4.14, 7.52, 10.64, 10.98, 15.10, 17.87):
        d = t - s
        if -0.07 < d < 0.16:
            return min(smooth((0.07 + d) / 0.064), smooth((0.16 - d) / 0.134))
    return 0.0


def gesture(center, t, accent):
    # Small independent head and torso movements at the calibrated portrait distance.
    s = np.sin
    breath = s(1.46 * t + 0.26)
    angles = np.float32(
        [
            s(3.2 * t + 0.2) * 0.78
            + 0.54 * s(0.9 * t)
            + s(6.6 * t) * 0.28
            + 0.9 * accent,
            1.56 * s(t * 0.97) + 0.5 * s(3.03 * t + 0.3),
            1.29 * s(t * 1.65) - 0.3 * s(2.23 * t),
        ]
    )
    x = s(t * 1.56) * 4 + s(1.95 * t + 2.6) * 2
    y = 1.42 * breath + 1.15 * s(3.2 * t)
    r = cv.Rodrigues(np.deg2rad(angles))[0]
    h = np.column_stack([r, center - r @ center + np.float32([x, y, 0.0]) * 0.0004])
    b = np.eye(3, 4, dtype="f")
    b[1, 3] = breath * 0.00088
    b[0, 3] = x * 0.00009
    return h, b


def frontal(root, reference):
    # Read a single 3D anchor instead of loading all 160 views for a conversation.
    shapes = {
        "v": (19680, 3),
        "markers": (1090,),
        "rgb": (1280, 720, 3),
        "xyz": (320, 180, 4),
        "weight": (320, 180, 1),
        "lag": (320, 180, 1),
        "res": (7, 2, 320, 180),
        "light": (7, 3, 320, 180),
    }
    with safe_open(root / "turn.safetensors", framework="pt") as f:
        data = {k: f.get_slice(k)[:1] for k in shapes}
        if (
            f.get_tensor("center")[0] != 0
            or f.get_tensor("samples")[0] != 0
            or any(
                t.shape != (1, *shapes[k]) or not t.isfinite().all()
                for k, t in data.items()
            )
            or not np.array_equal(data["v"][0], reference)
            or data["xyz"][..., 2].min() <= 0
            or data["rgb"].dtype != torch.uint8
        ):
            raise ValueError("Invalid frontal speech anchor")
    del data["v"]
    points = data.pop("markers")[0, :956].numpy().reshape(478, 2)
    return points, {k: t.cuda() for k, t in data.items()}


class Speaker(TurnRig, ExpressionRenderer):
    @torch.inference_mode()
    def __init__(self, root, turning=False):
        super().__init__(root, learning=True, yaw=not turning)
        self.load_face(root)
        self.shape, self.offset = voice_basis(load_weights(root, "voice"), self.codes)
        if self.alignment is None:
            raise ValueError("Missing GNM alignment")
        self.turning = turning
        self.emphasis = self.slow = 0.0
        if turning:
            self.load(root)
            if self.markers is None or not np.array_equal(self.reference, self.path[0]):
                raise ValueError("Mismatched GNM turn anchors")
            self.guide = MotionGuide(self.markers[:, :956], self.samples)
        else:
            self.points2d, fields = frontal(root, self.reference)
            self.bind(fields, 0)
            self.light = (
                upscale(fields["light"][0, 0], (1280, 720)).reshape(-1, 3) / 510
            )
            self.res = fields["res"][0, 0].float()
            self.pivot = self.reference[self.alignment.indices[1]] + np.float32(
                [0, 0.034, 0.105]
            )

    def track(self, frame):
        i, (cue, pcm) = frame
        level = min(
            1.0, np.sqrt(np.mean(np.frombuffer(pcm, "<i2").astype("f") ** 2)) / 2200
        )
        t = i / 24.0
        c = cue.copy()
        idx = self.alignment.indices
        if self.turning:
            # Stay on the left/right portion of turns.mp4, before the up/down tilt.
            phase = 216 - abs(i % 432 - 216)
            z = sample_index(self.samples, phase)
            pose = self.pose(z)
            base = pose[0]
            raw = self.guide.reference(z).reshape(478, 2)
            c = profile_cue(c, yaw_signal(raw))
            rotation = _poses(np.stack([self.reference, pose[0]]), self.head)[1, :, :3]
        else:
            c[-1] = blink(t)
            base = self.reference
            raw = self.points2d
            rotation = np.eye(3, dtype="f")
        v = base.copy()
        v[:17821] += (c @ self.shape).reshape(-1, 3) @ rotation.T
        projected = project_points(v[idx], self.matrix) - project_points(
            base[idx], self.matrix
        )
        offset = (c @ self.offset).reshape(478, 2)
        # Trust measured 2D lip contours most when facing forward.
        p = (
            raw
            + projected
            + max(0.0, 1 - abs(yaw_signal(raw)) * 1.6) * (offset - projected)
        )
        lips = float(np.clip((1 - c[0]) / 0.55, 0, 1))
        if self.turning:
            return pose, ExpressionPose(v, 0.0, lips), p
        self.emphasis += 0.32 * (level - self.emphasis)
        self.slow += 0.09 * (self.emphasis - self.slow)
        head, body = gesture(self.pivot, t, self.emphasis - self.slow)
        moved = v @ head[:, :3].T + head[:, 3]
        p += project_points(moved[idx], self.matrix) - project_points(
            v[idx], self.matrix
        )
        return (
            ExpressionPose(moved, float(c[-1]), lips),
            base @ head[:, :3].T + head[:, 3],
            head,
            body,
            p,
        )

    @torch.inference_mode()
    def render(self, tracked):
        if self.turning:
            return rgb8(self.speaking(self, *tracked))
        expr, base, head, body, p = tracked
        h, b = tensor(head), tensor(body)
        motion = upscale(self.project(h, b).permute(2, 0, 1) + self.res, (640, 360))
        motion = self.jaw_motion(motion, self.jaw_field(base, expr, p))
        image, z = self.shell(h, b, motion, self.light)
        self.last = h
        image.copy_(self.shoulders.fill(image, z))
        self.paint(image, expr.vertices, p, expr.eyes, expr.lips)
        return rgb8(image)

    def warmup(self):
        for i in (0, 41, 42):
            self.render(self.track((i, (SHAPES[1], bytes(2 * STEP)))))
        if not self.turning:
            self.last = tensor(np.eye(3, 4))


def mux(rig, frames, output):
    # The same frame clock drives RGB and sound. No source artwork or scratch recording.
    read_fd, write_fd = os.pipe()
    count = samples = 0
    with (
        os.fdopen(read_fd, "rb") as sound,
        os.fdopen(write_fd, "wb", buffering=0) as writer,
    ):
        raw = ["-thread_queue_size", "8", "-probesize", "32", "-analyzeduration", "1"]
        cmd = [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-n",
            *raw,
            "-f",
            "rawvideo",
            "-s",
            "720x1280",
            "-r",
            "24",
            "-pix_fmt",
            "rgb24",
            "-i",
            "pipe:0",
            *raw,
            "-f",
            "s16le",
            "-ar",
            "24000",
            "-ac",
            "1",
            "-i",
            f"pipe:{read_fd}",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-threads",
            "6",
            "-pix_fmt",
            "yuv420p",
            "-crf",
            "12",
        ]
        if output:
            cmd += [
                "-movflags",
                "+faststart",
                "-c:a",
                "aac",
                "-b:a",
                "112k",
                str(output),
            ]
        else:
            cmd += [
                "-tune",
                "zerolatency",
                "-c:a",
                "pcm_s16le",
                "-flush_packets",
                "1",
                "-f",
                "nut",
                "pipe:1",
            ]

        def read():
            nonlocal count, samples
            pair = next(frames, None)
            if pair is None:
                writer.close()
                return None
            cue, pcm = pair
            if writer.write(pcm) != len(pcm):
                raise BrokenPipeError("Audio output closed")
            samples += len(pcm) // 2
            count += 1
            return count - 1, (cue, pcm)

        with sp.Popen(cmd, stdin=sp.PIPE, pass_fds=(read_fd,)) as proc:
            sound.close()
            with writer, proc.stdin:
                report = pump(rig, read, proc.stdin)
            if proc.wait() or report["frames"] != (samples + STEP - 1) // STEP:
                raise RuntimeError("Incomplete speech export")
    if output:
        info = json.loads(
            sp.check_output(
                [
                    "ffprobe",
                    "-v",
                    "error",
                    "-show_entries",
                    "stream=codec_type,nb_frames,duration",
                    "-of",
                    "json",
                    str(output),
                ]
            )
        )
        streams = {s["codec_type"]: s for s in info["streams"]}
        if (
            int(streams["video"]["nb_frames"]) != count
            or abs(float(streams["audio"]["duration"]) - samples / 24000) > 1 / 24
        ):
            raise RuntimeError("Encoded speech duration mismatch")
    report.update(
        samples=samples, peak_reserved_mib=torch.cuda.max_memory_reserved() / 2**20
    )
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    parser.add_argument("--turn", action="store_true")
    parser.add_argument("--output", type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--marked", action="store_true")
    mode.add_argument("--dialog", action="store_true")
    parser.add_argument("--microphone", action="store_true")
    mode.add_argument("--audio", type=Path)
    args = parser.parse_args()
    if args.microphone and not args.audio:
        parser.error("--microphone requires --audio")
    if args.output and (args.microphone or args.dialog):
        parser.error("Live input is not recorded")
    if args.output and args.output.exists():
        raise FileExistsError(args.output)
    cv.setNumThreads(5)
    start = time.perf_counter()
    if args.dialog:
        frames = conversation(sys.stdin.buffer.raw)
    elif args.marked:
        frames = marked_frames(sys.stdin.buffer.read(MAX_PACKET + 1))
    else:
        source = (
            Microphone(sys.stdin.buffer.raw) if args.microphone else sys.stdin.buffer
        )
        model = AudioModel(args.model, args.audio)
        if args.microphone:
            model(bytes(WINDOW * 2))
        frames = audio_frames(source, model)
    rig = Speaker(args.model, args.turn)
    if not args.output:
        rig.warmup()
    if args.microphone:
        skipped = source.start_live()
    print(f"GNM ready in {time.perf_counter() - start:.2f} s", file=sys.stderr)
    if args.microphone:
        # Monitor silently to avoid feeding the speakers back into the microphone.
        control = enumerate(frames)
        report = pump(rig, lambda: next(control, None), sys.stdout.buffer)
        report.update(startup_samples=skipped, dropped_samples=source.dropped - skipped)
    else:
        report = mux(rig, frames, args.output)
    print(json.dumps(report), file=sys.stderr)


if __name__ == "__main__":
    main()
