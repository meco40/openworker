"""Offline bridge. Only private, freshly computed EHM intermediates reach GUAVA."""

import argparse
import hashlib
import inspect
import multiprocessing
import os
import shutil
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from capture import learning_roles
from prepare_models import MODELS, TRAINING_ASSETS
from worker import CAPTURE, OUTPUT, capture_digest, check_sources

WEIGHTS = Path("/weights")
# Hash of sorted, length-independent path / binary SHA-256 pairs after prepare_models.
TREE = "1cad24c3dd7be5273685c05b8864ae152a32e9c294a5dac2e64e849cd590379c"


def tree_digest(root):
    digest = hashlib.sha256()
    training = set()
    for path in sorted(root.rglob("*"), key=lambda p: p.relative_to(root).as_posix()):
        if path.is_symlink():
            raise ValueError("Unexpected model link")
        if path.is_dir():
            continue
        if not path.is_file():
            raise ValueError("Unexpected model file")
        with path.open("rb") as stream:
            checksum = hashlib.file_digest(stream, "sha256")
        # Training weights are pinned separately to preserve the original tracker hash.
        if path.parent == root / "hub/checkpoints" and path.name in TRAINING_ASSETS:
            if (path.stat().st_size, checksum.hexdigest()) != TRAINING_ASSETS[
                path.name
            ]:
                raise ValueError("Invalid training asset")
            training.add(path.name)
            continue
        digest.update(path.relative_to(root).as_posix().encode("utf-8") + b"\0")
        digest.update(checksum.digest())
    if training and training != TRAINING_ASSETS.keys():
        raise ValueError("Incomplete training assets")
    return digest.hexdigest()


def _replace(path, old, new):
    source = path.read_text("utf-8")
    if source.count(old) != 1:
        raise ValueError(f"Unexpected upstream code at {path}")
    path.write_text(source.replace(old, new), "utf-8")


def _vendor(name):
    """Make an ephemeral copy of the pinned code. Model files stay read-only."""
    src = WEIGHTS / name
    work = Path("/opt") / name
    for entry in src.iterdir():
        dest = work / entry.name
        if entry.name in ("assets", "pretrained"):
            dest.symlink_to(entry)
        elif entry.is_dir():
            shutil.copytree(entry, dest)
        else:
            shutil.copyfile(entry, dest)
    os.chdir(work)
    sys.path.insert(0, str(work))
    if name == "tracker":
        from optimizer_compat import patch_optimizers

        patch_optimizers(work)
        _lock_identity(work)
        # A profile can leave the upstream head crop. Retry the original
        # frame and return its own landmarks in the expected crop coordinates.
        detect = "lmk_mp = self.mp_detector.run(crop_info['img_crop'])['pts']"
        _replace(
            work / "src/data_prepare_pipeline.py",
            detect,
            detect + """
        if lmk_mp is None:
            from anatomy_targets import profile_landmarks
            try:
                xy = profile_landmarks(img_rgb, self.mp_detector.detector)
            except ValueError:
                pass
            else:
                xy = (xy * img_rgb.shape[1::-1]).astype(np.float32)
                lmk_mp = _transform_pts(xy, crop_info['M_o2c'])""",
        )
        _replace(
            Path("src/modules/human_matting/stylematte.py"),
            '"facebook/mask2former-swin-tiny-coco-instance",cache_dir="assets/StyleMatte",local_files_only=False',
            '"/weights/mask2former", local_files_only=True',
        )
    else:
        _replace(
            Path("models/UbodyAvatar/__init__.py"),
            "from .gaussian_render import GaussianRenderer",
            "",
        )
        _replace(
            Path("models/UbodyAvatar/ubody_gaussian.py"), "import open3d as o3d", ""
        )
        _replace(
            Path("models/modules/net_module/dino_encoder.py"),
            "'facebookresearch/dinov2', 'dinov2_vitb14', pretrained=True",
            "'/weights/hub/facebookresearch_dinov2_main', 'dinov2_vitb14', source='local', pretrained=True",
        )

    # Chumpy used by the licensed 2020 files predates Python 3.11 and NumPy 1.24.
    # Restrict its compatibility shims to this isolated child process.
    import numpy as np

    inspect.getargspec = inspect.getfullargspec
    for alias, kind in {
        "float": float,
        "int": int,
        "bool": bool,
        "object": object,
        "str": str,
        "complex": complex,
        "unicode": str,
    }.items():
        vars(np).setdefault(alias, kind)


def _lock_identity(work):
    # The upstream optimizers always reset subject geometry in run(). Keep the
    # fitted photo geometry for clip camera/pose fitting, including the holdout.
    root = work / "src/modules/refiner"
    body = root / "ehm_refiner.py"
    _replace(
        body,
        "if batch_id>0:",
        'if batch_id>0 or getattr(self, "fixed_identity", False):',
    )
    for key in ("head_scale", "hand_scale", "joints_offset"):
        init = f"id_share_rlt['{key}']="
        _replace(body, init, 'if not getattr(self, "fixed_identity", False): ' + init)
    _replace(
        root / "flame_refiner.py",
        "[g_flame_shape], 'lr': 1e-4",
        "[g_flame_shape], 'lr': 0.0 if getattr(self, 'fixed_identity', False) else 1e-4",
    )
    for optimizer in (body, root / "flame_refiner.py"):
        _replace(
            optimizer,
            "build_minibatch(list(tracked_rlt.keys()), share_id=True)",
            "build_minibatch(list(tracked_rlt.keys()), batch_size=96, share_id=True)",
        )
    _replace(
        work / "src/utils/lmdb.py",
        "b''.join(map(lambda x:int.to_bytes(x,1,'little'), payload_encoded.numpy().tolist()))",
        "payload_encoded.numpy().tobytes()",
    )


def _track(capture, scratch, probe, draft=False, quality=False):
    _vendor("tracker")
    from track_inputs import TrackingSession, _runtime, _track_one, track

    if probe:
        photo = capture["photos"][0]
        dest = scratch / "photo-0"
        dest.mkdir()
        _track_one(
            TrackingSession(_runtime(), draft),
            CAPTURE / photo["file"],
            photo,
            dest,
            True,
        )
    else:
        track(CAPTURE, capture, scratch, draft=draft, quality=quality)


def _export(capture, scratch, draft, probe):
    _vendor("guava")
    from export_rig import export_rig

    names = [*capture["clips"], *(f"photo-{i}" for i in range(len(capture["photos"])))]
    paths = {name: scratch / name for name in names}
    dest = scratch / "reference" if probe and not OUTPUT.is_dir() else OUTPUT
    export_rig(
        paths, capture, capture_digest(capture), MODELS, dest, draft=draft, probe=probe
    )


def _launch(function, *args):
    child = multiprocessing.get_context("spawn").Process(target=function, args=args)
    child.start()
    child.join()
    if child.exitcode != 0:
        raise SystemExit(f"{function.__name__} failed ({child.exitcode})")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("track", "probe-tracker"))
    parser.add_argument("--draft", action="store_true")
    parser.add_argument("--quality", action="store_true")
    parser.add_argument("--with-hands", action="store_true", default=None)
    args = parser.parse_args()
    probe = args.action == "probe-tracker"
    if (not probe or OUTPUT.is_dir()) and any(OUTPUT.iterdir()):
        parser.error("Output must be empty")
    capture = check_sources(CAPTURE, draft=args.draft)
    learning_roles(capture, with_hands=args.with_hands)
    if tree_digest(WEIGHTS) != TREE:
        parser.error(
            "Model tree mismatch. Prepare a new tree from the pinned artifacts."
        )
    print("Verified EHM, SMPL-X, FLAME, MANO and GUAVA assets", flush=True)
    with TemporaryDirectory() as temp:
        scratch = Path(temp)
        _launch(_track, capture, scratch, probe, args.draft, args.quality)
        _launch(_export, capture, scratch, args.draft, probe)
    print(
        "Reference photo tracked and GUAVA prior generated"
        if probe
        else "Rig exported",
        flush=True,
    )


if __name__ == "__main__":
    main()
