"""Generate per-frame training targets. Run in the offline tracker container."""

from contextlib import ExitStack
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
from capture import CHEST_UP
from mediapipe.tasks.python import vision
from worker import digest, read_object


def profile_landmarks(rgb, detector):
    """Re-detect on this frame and invert the crop, without borrowing another pose."""
    h, w = rgb.shape[:2]
    center = (w / 2, h * 0.275 if h > w else h / 2)
    for scale in (1.0, 0.8, 1.25, 1.55):
        for angle in (0, -15, 15, -30, 30):
            matrix = cv2.getRotationMatrix2D(center, angle, 224 / (w * scale))
            matrix[:, 2] += 112 - np.asarray(center)
            crop = cv2.warpAffine(
                rgb, matrix, (224, 224), borderMode=cv2.BORDER_REPLICATE
            )
            result = detector.detect(
                mp.Image(image_format=mp.ImageFormat.SRGB, data=crop)
            )
            if not result.face_landmarks:
                continue
            xy = np.array([(p.x, p.y) for p in result.face_landmarks[0]])
            pts = cv2.transform((xy * 224)[None], cv2.invertAffineTransform(matrix))[
                0
            ] / (w, h)
            if (
                np.all((pts >= 0) & (pts <= 1))
                and abs(pts[33, 0] - pts[263, 0]) >= 0.03
            ):
                return pts
    raise ValueError("No valid profile landmarks on current frame")


def detect(*, motion=False, learning=False):
    if motion and learning:
        raise ValueError("Motion and training points must be extracted independently")
    task = Path("/landmarker/face_landmarker.task")
    if (
        digest(task)
        != "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff"
    ):
        raise ValueError("Unexpected landmark model")
    opts = vision.FaceLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(model_asset_path=str(task)), num_faces=1
    )
    info = read_object(Path("/tracks/tracks.json"))
    if learning:
        from anatomy import MARKS
        from anatomy_fit import projection
        from safetensors.torch import save as save_points

        payload = dict(projection(Path("/assets")).state_dict())
        sources = {}
    with ExitStack() as stack:
        detector = stack.enter_context(vision.FaceLandmarker.create_from_options(opts))
        fallback = None
        for role in ("holdout",) if motion else CHEST_UP:
            path = Path("/capture") / f"{role}.mp4"
            if digest(path) != info["clips"][role]["sourceSha256"]:
                raise ValueError(f"Unmatched training video {role}")
            stream = cv2.VideoCapture(str(path))
            frames = []
            recovered = []
            try:
                while True:
                    ok, frame = stream.read()
                    if not ok:
                        break
                    rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                    result = detector.detect(
                        mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
                    )
                    points = np.zeros((478, 2), dtype=np.float32)
                    if result.face_landmarks:
                        points[:] = [(p.x, p.y) for p in result.face_landmarks[0]]
                    elif motion:
                        if fallback is None:
                            retry = vision.FaceLandmarkerOptions(
                                base_options=opts.base_options,
                                num_faces=1,
                                min_face_detection_confidence=0.1,
                                min_face_presence_confidence=0.1,
                            )
                            fallback = stack.enter_context(
                                vision.FaceLandmarker.create_from_options(retry)
                            )
                        points[:] = profile_landmarks(rgb, fallback)
                        recovered.append(len(frames))
                    frames.append(points)
            finally:
                stream.release()
            data = np.stack(frames)
            print(role, len(data), "detected", np.count_nonzero(data[:, 0, 0]))
            if recovered:
                print("Profile re-detections on original frames", recovered)
            if learning:
                import torch

                payload[role] = torch.from_numpy(np.ascontiguousarray(data[:, MARKS]))
                sources[role] = info["clips"][role]["sourceSha256"]
                continue
            if motion:
                # Only sparse tracked motion leaves this process. No image, descriptor
                # or identity data from the test video goes into training or the model.
                from anatomy import MARKS
                from safetensors.numpy import save

                motion_data = np.ascontiguousarray(data[:, MARKS])
                with Path("/output/face-motion.safetensors").open("xb") as file:
                    file.write(
                        save({"points": motion_data}, metadata={"source": digest(path)})
                    )
                continue
            with (Path("/output") / f"{role}-targets.npy").open("xb") as file:
                np.save(file, data, allow_pickle=False)
    if learning:
        with Path("/output/learning-points.safetensors").open("xb") as file:
            file.write(save_points(payload, metadata=sources))


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--motion", action="store_true")
    mode.add_argument("--learning", action="store_true")
    detect(**vars(parser.parse_args()))
