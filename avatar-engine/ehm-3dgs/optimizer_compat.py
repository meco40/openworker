"""Adapt the worker's private copy of EHM-Tracker 0b3e90d5 before import."""

from pathlib import Path
from textwrap import indent


def patch_optimizers(root: Path) -> None:
    directory = root.resolve() / "src/modules/refiner"
    pending = {}
    for name, count in (("flame_refiner.py", 2), ("ehm_refiner.py", 1)):
        path = directory / name
        if path.resolve() != path or path.stat().st_nlink != 1:
            raise ValueError(f"Expected a private copy of {path}")
        source = path.read_text(encoding="utf-8")
        backward = "            total_loss.backward()"
        if (
            source.count(".backward(") != count
            or source.count(backward) != count
            or source.count("batch_size = len(track_frames)") != 1
            or "torch.isfinite(total_loss)" in source
        ):
            raise ValueError(f"Unexpected optimizer in {name}")

        if name == "flame_refiner.py":
            face = "if share_id:\n                temp_loss = torch.mean(torch.square(batch_flame['expression_params'][1:]"
            eyes = "temp_loss = torch.mean(torch.square(eye_pose_code[1:] - eye_pose_code[:-1])) * 1e6"
            if (
                source.count(face) != 1
                or source.count(eyes + "\n") != 1
                or source.count("else:\n                temp_loss = 0\n") != 1
            ):
                raise ValueError(f"Unexpected temporal losses in {name}")
            source = source.replace(
                face, face.replace("share_id", "share_id and batch_size > 1")
            )
            source = source.replace(eyes, eyes + " / interval if batch_size > 1 else 0")
        else:
            start = "            mtn_reg_loss = 0\n"
            end = (
                "            total_loss = loss_3d + loss_2d + loss_prior + mtn_reg_loss"
            )
            before, marker, tail = source.partition(start)
            motion, total, after = tail.partition(end)
            if (
                not marker
                or not total
                or source.count("mtn_reg_loss +=") != 5
                or motion.count("mtn_reg_loss += self.metric(") != 5
            ):
                raise ValueError(f"Unexpected motion loss in {name}")
            guarded = "            if batch_size > 1:\n" + indent(motion, "    ")
            source = before + marker + guarded + total + after

        guard = (
            "            if not torch.isfinite(total_loss).all():\n"
            f'                raise FloatingPointError("Non-finite total_loss in {name}")\n'
        )
        source = source.replace(backward, guard + backward)
        compile(source, str(path), "exec")
        pending[path] = source

    for path, source in pending.items():
        path.write_text(source, encoding="utf-8", newline="\n")
