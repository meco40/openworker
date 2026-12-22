"""Camera-free speech for the local Studio v2 Gaussian avatar."""

import argparse
import json
import os
import subprocess as sp
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from mmap import PAGESIZE
from pathlib import Path

import cv2 as cv
import numpy as np
import torch
from safetensors import safe_open

from actor_gnm import ExpressionPose, ExpressionRenderer
from landmark_fit import marker_binding
from live_gnm import load_weights, pump
from live_shell import ease, project_points, tensor
from performance_gnm import Performance
from rig_motion import _poses
from speech_motion import (
    MANDIBLE,
    MAX_PACKET,
    MAXILLA,
    SHAPES,
    STEP,
    TONGUE,
    VOICE_ROWS,
    WINDOW,
    AudioModel,
    Microphone,
    audio_frames,
    conversation,
    marked_frames,
    pcm_frames,
    tongue_weights,
)
from strand_gnm import HairCloud
from turn_control import YawMap, compose, extend_head, head_turn, neck_fade, unturn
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
LIP_GAP = np.float32([0.3, 18.9, 14.4, 11.8, 16.9, 4.2, 8.5, 12, 3, 11.6, 0.4, 18, 0])[
    VOICE_ROWS
]


def profile_cue(cue, yaw):
    # The projected jaw opens too far in three-quarter views. Preserve
    # bilabial closures and the measured front and full-profile poses.
    angle = abs(yaw)
    gap = float(cue @ LIP_GAP)
    amount = 0.07 * min(1.0, angle * 1.6) * min(1.0, gap / 16) ** 2
    oblique = smooth((angle - 0.12) / 0.40) * smooth((1 - angle) / 0.28)
    gain = (1 - amount) * (1 - 0.105 * oblique * smooth((gap - 4) / 5))
    return gain * cue + (1 - gain) * SHAPES[0]


def voice_basis(data, code):
    if (
        set(data) != {"shape", "offset", "binding"}
        or data["binding"].dtype != torch.uint8
        or not np.array_equal(data["binding"], marker_binding(code))
        or any(
            data[k].shape != (13, n)
            or data[k].dtype != torch.float32
            or data[k][0].count_nonzero()
            or data[k].abs().max() > limit
            for k, n, limit in (("shape", 53463, 0.06), ("offset", 956, 70))
        )
    ):
        raise ValueError("Invalid GNM voice calibration")
    return data["shape"].numpy()[VOICE_ROWS], data["offset"].numpy()[VOICE_ROWS]


# GNM tongue_000 (advance), _001 (lift), _002 (curl), arch opening in mm.
ARTICULATION = np.float32(
    [
        [0, 0, 0, 1.98],  # rest
        [0.11, 0.23, -0.09, 1.4],  # a
        [0.14, 0.20, 0.10, 1.15],  # e
        [0.045, 0.22, -0.16, 2.4],  # i
        [-0.05, 0.05, -0.10, 0.35],  # o
        [-0.14, 0.13, -0.18, 0.9],  # u
        [-0.15, 0.12, 0.02, 2.4],  # s
        [-0.08, 0.27, 0.08, 1.1],  # sh
        [0, 0, 0, 4.67],  # f
        [0.22, 0.13, 0.69, 3.0],  # d/t/n
        [0, 0, 0, 3.2],  # m/b/p
        [-0.21, 0.06, -0.31, 3.7],  # r
        [0.185, 0.08, 1.2, 4.7],  # l
        [-0.28, 0.25, -0.68, 4.25],  # k/g
    ]
)


def articulate(shape, data, code, triangles, labels):
    """Bake the three GNM tongue modes and lower arch motion into the speech rig."""
    tongue = np.unique(triangles[labels == 5])
    lower = np.unique(triangles[labels == 4])
    if (
        not np.array_equal(data["binding"], marker_binding(code))
        or not np.array_equal(tongue, np.arange(TONGUE.start, TONGUE.stop))
        or not len(lower)
        or lower.min() < MANDIBLE.start
        or lower.max() >= MANDIBLE.stop
    ):
        raise ValueError("Mismatched GNM tongue calibration")
    controls = ARTICULATION
    v = shape[:-2].reshape(len(controls), -1, 3)
    v[:, tongue] += np.einsum("ij,jkl->ikl", controls[:, :3], data["modes"].numpy())
    v[:, MANDIBLE.start : TONGUE.stop] += (
        controls[:, 3, None, None] * data["jaw"].numpy()
    )


def blink(t):
    # Rapid closure, slower release and an occasional double blink.
    t %= 20.4
    for s in (1.71, 4.14, 7.52, 10.64, 10.98, 15.10, 17.87):
        d = t - s
        if -0.07 < d < 0.16:
            return min(smooth((0.07 + d) / 0.064), smooth((0.16 - d) / 0.134))
    return 0.0


def frontal_coverage(cue):
    # The geometry already interpolates the pose. A second long fade shows
    # the resting iris through the lid and the sealed lips over the teeth.
    return smooth(4 * float(cue[-1])), smooth(4 * (1 - float(cue[0])))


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


def read_turn(root):
    data = load_weights(root, "turn")
    # Float validation paged in the geometry. Touch one byte per mapped page
    # of colour data before the GPU transfer without cloning the 606 MiB maps.
    for key in ("rgb", "light"):
        data[key].view(-1)[::PAGESIZE].sum()
    return data


class Speaker(TurnRig, ExpressionRenderer):
    @torch.inference_mode()
    def __init__(self, root, turning=False, *, pending=None, performance=False, extend=False):
        super().__init__(root, learning=True, yaw=not turning, backdrop=turning)
        self.load_face(root)
        self.shape, self.offset = voice_basis(load_weights(root, "voice"), self.codes)
        tongue = tongue_weights(root)
        self.jaw = tongue["jaw"].numpy() if tongue is not None else None
        self.tongue = tongue["modes"].numpy() if tongue is not None else None
        self.phones = ARTICULATION[:, :3]
        self.oral_anchor = None
        if tongue is not None:
            articulate(self.shape, tongue, self.codes, self.tri, self.labels)
            if turning:
                self.oral_anchor = self.reference[
                    MANDIBLE.start : MAXILLA.stop
                ] - self.reference[MAXILLA].mean(0)
        if self.alignment is None:
            raise ValueError("Missing GNM alignment")
        self.turning = turning
        self.extend_turn = bool(extend) and turning  # opt-in: rigid head turn beyond the calibrated sweep
        self.emphasis = self.slow = 0.0
        if turning:
            self.load(root, pending=pending)
            # Without the hair layer the extension would carry the backdrop with the skull, so keep the clamp.
            self.extend_turn = self.extend_turn and self.hair is not None
            if self.markers is None or not np.array_equal(self.reference, self.path[0]):
                raise ValueError("Mismatched GNM turn anchors")
            self.guide = MotionGuide(self.markers[:, :956], self.samples)
            # Geometric skull yaw in degrees, so the ±45° limits are real angles.
            # yaw_signal is a landmark heuristic with a different scale per side.
            rotation = _poses(
                np.concatenate([self.reference[None], self.path]), self.head
            )[1:, :, :3]
            yaw = np.rad2deg(np.arctan2(rotation[:, 0, 2], rotation[:, 2, 2]))
            self.turn_map = YawMap(yaw, self.samples)
            head_y = self.reference[:17821, 1]
            self.skull_weight = neck_fade(head_y, head_y.max())
        else:
            # The crown can start inside the top 24 px. Let it move with the
            # skull and let Shoulders.fill reveal the calibrated backdrop.
            self.bottom = ease((1280 - self.sampling[..., 1]) / 24)
            self.points2d, fields = frontal(root, self.reference)
            hair = root / "turn_hair.safetensors"
            if hair.is_file():
                self.hair = HairCloud(hair, self.reference[None], first=True)
            self.bind(fields, 0)
            self.light = (
                upscale(fields["light"][0, 0], (1280, 720)).reshape(-1, 3) / 510
            )
            self.res = fields["res"][0, 0].float()
            if self.hair is not None:
                self.hair.prepare_speech(self)
        self.pivot = self.reference[self.alignment.indices[1]] + np.float32(
            [0, 0.034, 0.105]
        )
        self.performance = Performance(root, self, LIP_GAP) if performance else None
        if turning and self.performance is not None and self.performance.driver is None:
            self.performance = None

    def pose_head(self, vertices, skull):
        # Turned head from the calibrated anchors, with the recorded skull offset applied first.
        turned = _poses(np.stack([self.reference, vertices]), self.head)[1]
        out = np.empty((3, 4), np.float32)
        out[:, :3] = turned[:, :3] @ skull[:, :3]
        out[:, 3] = turned[:, :3] @ skull[:, 3] + turned[:, 3]
        return out

    def carry_head(self, pose, skull):
        """Move skull, hair and neck by the recorded skull offset, as pose_head() moves the face.

        Offsets reach 8 degrees during speech. Moving only the face doubled the nose and brows, so a rig
        that cannot move the skull (no hair layer or backdrop) drops the offset. Returns the pose and the head.
        """
        vertices, (j, t, error, *turn) = pose
        if self.hair is None or self.turn_weight is None:
            return pose, self.pose_head(vertices, np.eye(3, 4, dtype=np.float32))
        head = self.pose_head(vertices, skull)
        turned = _poses(np.stack([self.reference, vertices]), self.head)[1]
        # The same offset, expressed in the camera frame of the already turned head.
        carried = compose(compose(turned, skull), unturn(turned))
        moved = extend_head(vertices, carried, self.skull_weight)
        if turn:
            carried = compose(carried, turn[0])
        return (moved, (j, t, error, carried)), head

    def extend_pose(self, pose, extra):
        """Calibrated edge pose plus a rigid head turn of extra degrees about the skull pivot.

        The torso, shoulders and hair anchors stay on the calibrated pose; the turn fades out at the neck.
        Returns the moved vertices with (j, t, error, turn), and the 2D landmark shift the turn causes.
        """
        vertices, (j, t, error) = pose
        turn = head_turn(extra, self.pivot)
        moved = extend_head(vertices, turn, self.skull_weight)
        idx = self.alignment.indices
        shift = project_points(moved[idx], self.matrix) - project_points(vertices[idx], self.matrix)
        return (moved, (j, t, error, turn)), shift

    def track(self, frame, turn=None):
        i, (cue, pcm) = frame
        shift = 0.0
        if self.turning:
            if turn is None:
                # --turn: the calibrated left/right portion of turns.mp4, forward and back.
                phase = 216 - abs(i % 432 - 216)
                z = sample_index(self.samples, phase)
            else:
                # Worker-driven yaw in degrees, mapped onto the same calibrated sweep.
                z = self.turn_map.index(turn)
            pose = self.pose(z)
            extra = self.turn_map.extra(turn) if self.extend_turn and turn is not None else 0.0
            if extra:
                pose, shift = self.extend_pose(pose, extra)
        if self.performance is not None:
            if isinstance(cue, np.ndarray):
                if self.performance.driver is not None and pcm:
                    cue = self.performance.continuous_pcm(pcm, i)
                else:
                    cue = self.performance.continuous(cue, i)
            if self.turning:
                # The turn owns the shoulders. The performance supplies the expression and the
                # recorded skull offset, which moves the whole head.
                pose, head = self.carry_head(pose, cue[1])
                vertices, _, _, p = self.performance.track((cue[0], head, cue[2]))
                return pose, ExpressionPose(vertices, 1.0, 1.0), p
            vertices, head, body, p = self.performance.track(cue)
            base = self.reference @ head[:, :3].T + head[:, 3]
            return ExpressionPose(vertices, 1.0, 1.0), base, head, body, p
        level = min(
            1.0, np.sqrt(np.mean(np.frombuffer(pcm, "<i2").astype("f") ** 2)) / 2200
        )
        t = i / 24.0
        c = cue.copy()
        idx = self.alignment.indices
        if self.turning:
            base = pose[0]
            raw = self.guide.reference(z).reshape(478, 2) + shift
            c = profile_cue(c, yaw_signal(raw))
            rotation = _poses(np.stack([self.reference, pose[0]]), self.head)[1, :, :3]
        else:
            c[-1] = blink(t)
            base = self.reference
            raw = self.points2d
            rotation = np.eye(3, dtype="f")
        v = base.copy()
        if self.oral_anchor is not None:
            # The turn already contains speech-independent tongue and jaw motion.
            v[MANDIBLE.start : MAXILLA.stop] = self.oral_anchor @ rotation.T + base[
                MAXILLA
            ].mean(0)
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
        if self.turning:
            lips = float(np.clip((1 - c[0]) / 0.55, 0, 1))
            return pose, ExpressionPose(v, 0.0, lips), p
        eyes, lips = frontal_coverage(c)
        self.emphasis += 0.32 * (level - self.emphasis)
        self.slow += 0.09 * (self.emphasis - self.slow)
        head, body = gesture(self.pivot, t, self.emphasis - self.slow)
        moved = v @ head[:, :3].T + head[:, 3]
        p += project_points(moved[idx], self.matrix) - project_points(
            v[idx], self.matrix
        )
        return (
            ExpressionPose(moved, eyes, lips),
            base @ head[:, :3].T + head[:, 3],
            head,
            body,
            p,
        )

    @torch.inference_mode()
    def render(self, tracked):
        if self.turning:
            return rgb8(self.speaking(self, *tracked), yuv=self.yuv)
        expr, base, head, body, p = tracked
        h, b = tensor(head), tensor(body)
        motion = upscale(self.project(h, b).permute(2, 0, 1) + self.res, (640, 360))
        field = (
            self.mesh_flow(base, expr.vertices)
            if self.performance is not None
            else self.jaw_field(base, expr, p)
        )
        moved = self.jaw_motion(motion, field)
        motion = self.hair.protect(motion, moved) if self.hair is not None else moved
        image, z = self.shell(h, b, motion, self.light)
        self.last = h
        image.copy_(self.shoulders.fill(image, z))
        self.paint(
            image,
            expr.vertices,
            p,
            expr.eyes,
            expr.lips,
            blink_only=self.performance is None,
        )
        return rgb8(image, yuv=self.yuv)

    def warmup(self):
        # Include silence and an interpolated view. Both otherwise load CUDA
        # kernels during playback, at the first mouth closure or blended turn.
        for i, cue in ((0, 1), (21, 0), (41, 1), (42, 1)):
            self.render(self.track((i, (SHAPES[cue], bytes(2 * STEP)))))
        if not self.turning:
            if self.performance is not None:
                self.performance.previous = None
            self.last = tensor(np.eye(3, 4))
            if self.hair is not None:
                self.hair.state = None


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
    if args.marked:
        frames = marked_frames(sys.stdin.buffer.read(MAX_PACKET + 1))
    elif args.audio:
        source = (
            Microphone(sys.stdin.buffer.raw) if args.microphone else sys.stdin.buffer
        )
    # Overlap disk reads with speech startup. CUDA initialization and graph
    # capture stay on the main thread.
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(read_turn, args.model) if args.turn else None
        rig = Speaker(
            args.model,
            args.turn,
            pending=pending,
            performance=(args.model / "performance.safetensors").is_file(),
        )
    del pending
    if args.audio:
        if (
            rig.performance is not None
            and rig.performance.driver is not None
        ):
            if args.microphone:
                rig.performance.driver.step_pcm(bytes(2000))
            frames = pcm_frames(source)
        else:
            model = AudioModel(args.model, args.audio)
            if args.microphone:
                model(bytes(WINDOW * 2))
            frames = audio_frames(source, model)
    if args.dialog:
        frames = conversation(sys.stdin.buffer.raw, rig.performance)
    elif rig.performance is not None and not args.microphone:
        frames = rig.performance.plan(frames, args.marked)
    rig.yuv = not args.microphone
    if not args.output:
        rig.warmup()
    if args.microphone:
        skipped = source.start_live()
    print(f"GNM ready in {time.perf_counter() - start:.2f} s", file=sys.stderr)
    if args.microphone:
        # Monitor silently to avoid feeding the speakers back into the microphone.
        control = enumerate(frames)
        report = pump(
            rig, lambda: next(control, None), sys.stdout.buffer, pace_audio=True
        )
        report.update(startup_samples=skipped, dropped_samples=source.dropped - skipped)
    else:
        report = mux(rig, frames, args.output)
    print(json.dumps(report), file=sys.stderr)


if __name__ == "__main__":
    main()
