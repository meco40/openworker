"""Private binary pipe for the Windows gateway. Only GPU-rendered images leave the worker."""

import contextlib
import io
import sys
from concurrent.futures import ThreadPoolExecutor
from itertools import islice
from pathlib import Path

import cv2 as cv
import numpy as np
import torch

from live_shell import tensor
from speech_motion import (
    MAX_PACKET,
    AudioModel,
    audio_frames,
    marked_frames,
    packet,
    pcm_frames,
)
from turn_control import follow, loop_speed, loop_turn, speech_turn
from voice_gnm import Speaker, read_turn

BATCH = 6
LEAD = 6
TAIL = 8


def speech_pcm(data):
    # PCM16 of one speech request, with the same checks as the frame readers.
    if bool(int.from_bytes(data[:4], "little")):
        return packet(data)[1]
    if len(data) <= 4 or len(data) % 2:
        raise ValueError("Invalid PCM")
    return data[4:]


def transition(a, b, count):
    # Interpolate the two rigid transforms in rotation space, never blend images.
    def transform(first, last, t):
        rot = cv.Rodrigues(first[:, :3])[0]
        rot += t * (cv.Rodrigues(last[:, :3])[0] - rot)
        pose = first + t * (last - first)
        pose[:, :3] = cv.Rodrigues(rot)[0]
        return pose

    for i in range(1, count + 1):
        t = i / (count + 1)
        t = t * t * (3 - 2 * t)
        yield (
            a[0] + t * (b[0] - a[0]),
            transform(a[1], b[1], t),
            transform(a[2], b[2], t),
        )


def jpeg(image):
    ok, data = cv.imencode(
        ".jpg", cv.cvtColor(image, cv.COLOR_RGB2BGR), [cv.IMWRITE_JPEG_QUALITY, 94]
    )
    if not ok:
        raise ValueError("JPEG encoding failed")
    return len(data).to_bytes(4, "little") + data.tobytes()


class Preview:
    def __init__(self, root):
        self.root = root
        # The calibrated turn drives the head. Read it while CUDA starts, as the --turn CLI does.
        with ThreadPoolExecutor(1) as pool:
            pending = pool.submit(read_turn, root)
            self.rig = Speaker(root, True, pending=pending, performance=True)
        if self.rig.performance is None:
            raise ValueError("Turning preview needs the Audio2Face speech network")
        self.rig.warmup()
        self.idle = {0: list(self.rig.performance.idle())}
        self.audio = None

    def resting(self, state):
        if state not in self.idle:
            self.idle[state] = list(self.rig.performance.idle(state))
        return self.idle[state]

    def poses(self, request):
        # Yield (pose, yaw) per frame. The yaw in degrees drives the calibrated turn.
        idle_req = len(request) == 2
        limit = 58 if idle_req else 70
        if len(request) < 2 or request[0] >= len(self.idle[0]) or request[1] >= limit:
            raise ValueError("Unknown resting pose")
        code = request[1]
        if idle_req:
            if code < 9:
                target, state = divmod(code, 3)
            else:
                state, target = divmod(code - 9, 7)
        elif code < 21:
            target, state = divmod(code, 3)
        else:
            state, target = divmod(code - 21, 7)
        # The displayed resting frame seeds the turn, so a switch continues the head's motion.
        span = self.rig.turn_map.span
        if idle_req:
            schedule = loop_turn(target, span)
            if target != state:
                schedule = np.r_[np.zeros(LEAD), schedule]
            else:
                # A same-state loop starts at the requested frame, which the yaw is seeded from.
                schedule = np.roll(schedule, -request[0])
        else:
            # Lead-in, one entry per utterance frame, then the tail back to rest.
            turn = speech_turn(speech_pcm(request[2:]), span)
            schedule = np.r_[np.zeros(LEAD), turn, np.zeros(TAIL)]
        angles = loop_turn(state, span)
        yaw = follow(angles[request[0]], loop_speed(angles)[request[0]], schedule)
        for k, pose in enumerate(self.frames(request, state, target)):
            yield pose, yaw[k]

    def frames(self, request, state, target):
        origin = self.resting(state)[request[0]]
        self.rig.last = tensor(origin[1])
        if self.rig.hair is not None:
            self.rig.hair.state = None
        if len(request) == 2:
            poses = self.resting(target)
            if target != state:
                yield from transition(origin, poses[0], LEAD)
            else:
                # Same state: the loop goes on at the requested frame, as the browser's cache expects.
                poses = poses[request[0] :] + poses[: request[0]]
            yield from poses
            return
        data = request[2:]
        marked = bool(int.from_bytes(data[:4], "little"))
        if marked:
            source = marked_frames(data)
        else:
            if len(data) <= 4 or len(data) % 2:
                raise ValueError("Invalid PCM")
            if self.rig.performance.driver is not None:
                source = pcm_frames(io.BytesIO(data[4:]))
            else:
                if self.audio is None:
                    self.audio = AudioModel(self.root, Path("/voice"))
                source = audio_frames(io.BytesIO(data[4:]), self.audio)
        self.rig.performance.previous = None
        last = origin
        for i, (pose, _) in enumerate(
            self.rig.performance.plan(source, marked, target)
        ):
            if i == 0:
                yield from transition(origin, pose, LEAD)
            last = pose
            yield pose
        yield from transition(last, self.idle[0][0], TAIL)

    def serve(self, stream, out):
        poses = iter(())
        # The idle rig can already play while CUDA first loads the speech network.
        driver = self.rig.performance.driver
        with ThreadPoolExecutor(2) as pool:
            warm = pool.submit(list, driver.stream([bytes(2000)])) if driver else None
            while header := stream.read(4):
                length = int.from_bytes(header, "little")
                if len(header) != 4 or length > MAX_PACKET + 2:
                    raise ValueError("Invalid command")
                if warm is not None and (length > 2 or warm.done()):
                    warm.result()
                    warm = None
                if length:
                    request = stream.read(length)
                    if len(request) != length:
                        raise ValueError("Incomplete request")
                    poses = self.poses(request)
                batch = []
                for pose, angle in islice(poses, BATCH):
                    tracked = self.rig.track((0, (pose, b"")), turn=angle)
                    batch.append(pool.submit(jpeg, self.rig.render(tracked)))
                if not batch:
                    raise ValueError("No outstanding frames")
                payload = b"".join(frame.result() for frame in batch)
                out.write(len(payload).to_bytes(4, "little"))
                out.write(payload)
                out.flush()


if __name__ == "__main__":
    cv.setNumThreads(3)
    output = sys.stdout.buffer
    with contextlib.redirect_stdout(sys.stderr), torch.inference_mode():
        Preview(Path("/model")).serve(sys.stdin.buffer, output)
