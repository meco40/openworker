"""GNM v4 diagnostics in original image coordinates. No pose is applied twice."""

import subprocess
import sys
from functools import cache
from pathlib import Path
from tempfile import NamedTemporaryFile

import numpy as np

# OpenCV BGR, indexed by triangle region. The same palette covers joined meshes.
_BGR = np.array(
    [
        (235, 160, 65),  # skin
        (70, 255, 70),  # eyes
        (255, 235, 0),  # eyelids
        (0, 245, 255),  # upper teeth
        (0, 125, 255),  # lower teeth
        (240, 40, 255),  # tongue
        (45, 35, 255),  # lips
        (255, 90, 150),  # hair shell
        (150, 200, 150),  # torso
    ],
    dtype=np.float32,
)


def _geometry(fit):
    vertices, k, size = fit["vertices"], fit["K"], fit["size"]
    if vertices.ndim != 3 or vertices.shape[2] != 3 or not vertices.size:
        raise ValueError("Expected vertices [T,V,3]")
    if (
        k.shape != (len(vertices), 3, 3)
        or not np.isfinite(k).all()
        or np.any(k[:, (0, 1), (0, 1)] <= 0)
        or np.any(k[:, 1, 0] != 0)
        or np.any(k[:, 2] != [0, 0, 1])
    ):
        raise ValueError("Expected positive OpenCV K [T,3,3]")
    if size.shape != (2,) or size.dtype.kind not in "iu" or np.any(size <= 0):
        raise ValueError("Expected positive size [width,height]")
    return vertices, k, size


def _check_indices(indices, shape, limit):
    if (
        indices.shape != shape
        or indices.dtype.kind not in "iu"
        or not indices.size
        or indices.min() < 0
        or indices.max() >= limit
    ):
        raise ValueError(f"Expected integer indices {shape} in [0,{limit})")


def _project(xyz, k):
    uvz = xyz @ k.swapaxes(-1, -2)
    return uvz[..., :2] / uvz[..., 2:]


@cache
def _head_groups():
    """Keep only the masks, not a second copy of the GNM bases (tracker 3.12)."""
    from gnm.prediction import gnm_loader
    from gnm.shape import gnm_numpy

    head = gnm_numpy.GNM.from_custom_file("/models/gnm-v4/v4_0/gnm_head.npz")
    lids = ("eyelid_shrinkwrap", "eyelid_keepabove", "eyelid_thickness")
    gnm_loader.register_fitter_vertex_groups(head, group_names=lids)
    group = head.vertex_group_mask
    lips = group("upper_lip_region", "lower_lip_region")
    eyelids = group(*lids)
    teeth = group("teeth")
    return {
        "skin": group("skin") & ~eyelids & ~lips,
        "eyes": group("left_eye", "right_eye"),
        "eyelids": eyelids,
        "upper_teeth": teeth & group("upper_teeth_and_gums"),
        "lower_teeth": teeth & group("lower_teeth_and_gums"),
        "tongue": group("tongue"),
        "lips": lips,
    }


def reprojection(fit: dict, landmark_indices: np.ndarray) -> dict:
    """Pool GLR observations over T by original GNM vertex ID.

    Report unweighted Euclidean residuals and detector sigma separately in px.
    In-frame observations with positive finite sigma and projectable vertices
    count even if the fit projects outside the image. No visibility inference.
    """
    vertices, k, size = _geometry(fit)
    xy, sigma = fit["xy"], fit["sigma"]
    if xy.shape != (len(k), 729, 2) or sigma.shape != (len(k), 729, 1):
        raise ValueError("Expected xy [T,729,2] and sigma [T,729,1]")
    _check_indices(landmark_indices, (729,), vertices.shape[1])
    groups = _head_groups()
    if landmark_indices.max() >= len(groups["skin"]):
        raise ValueError("Landmarks must index the original GNM head")
    xyz = vertices[:, landmark_indices]
    sigma = sigma[..., 0]
    with np.errstate(divide="ignore", invalid="ignore", over="ignore"):
        error = np.linalg.norm(_project(xyz, k) - xy, axis=-1)
    valid = (
        np.all((xy >= 0) & (xy < size), axis=-1)
        & np.isfinite(xyz).all(axis=-1)
        & (xyz[..., 2] > 0)
        & np.isfinite(error)
        & np.isfinite(sigma)
        & (sigma > 0)
    )

    def summary(columns):
        mask = valid[:, columns]
        n = int(mask.sum())
        median = p95 = sm = sp = None
        if n:
            median, p95 = np.percentile(error[:, columns][mask], [50, 95]).tolist()
            sm, sp = np.percentile(sigma[:, columns][mask], [50, 95]).tolist()
        return {
            "n": n,
            "total": mask.size,
            "median_px": median,
            "p95_px": p95,
            "sigma_median_px": sm,
            "sigma_p95_px": sp,
        }

    result = {"all": summary(slice(None))}
    for name, group in groups.items():
        result[name] = summary(group[landmark_indices])
    return result


def _directions(u, v, k):
    # GNM film samples are at (col + .5, row + .5). Ray space is already CV.
    y = (v - float(k[1, 2])) / float(k[1, 1])
    x = (u - float(k[0, 2]) - float(k[0, 1]) * y) / float(k[0, 0])
    return x, y


def _mesh(mi, xyz, faces):
    if sys.version_info >= (3, 12):
        from gnm.shape.visualization import gnm_mitsuba

        return gnm_mitsuba.create_mitsuba_mesh(xyz, faces)

    # Torch 3.11 cannot import GNM. Use the same pre/post Mitsuba 3.10 APIs.
    if hasattr(mi.Mesh, "from_fields"):
        mesh = mi.Mesh(mi.Properties())
        mesh.from_fields(
            faces=mi.TensorXu32(faces.astype(np.uint32)),
            positions=mi.TensorXf32(xyz),
            normals=mi.TensorXf32(),
            texcoords=mi.TensorXf32(),
        )
    else:
        mesh = mi.Mesh("mesh", len(xyz), len(faces))
        params = mi.traverse(mesh)
        params["faces"] = faces.ravel()
        params["vertex_positions"] = xyz.ravel()
        params.update()
    return mesh


def _overlay_frames(fit, face_regions, frames):
    vertices, cameras, size = _geometry(fit)
    faces = fit["triangles"]
    _check_indices(faces, (len(faces), 3), vertices.shape[1])
    if face_regions is not None:
        _check_indices(face_regions, (len(faces),), len(_BGR))
    colors = _BGR[face_regions] if face_regions is not None else _BGR[0]

    import drjit as dr
    import mitsuba as mi

    mi.set_variant("llvm_ad_rgb")
    scene = None
    for frame, xyz, k in zip(frames, vertices, cameras, strict=True):
        if frame.shape != (size[1], size[0], 3):
            raise ValueError("Source dimensions do not match fit size")
        if not np.isfinite(xyz).all() or np.any(xyz[:, 2] <= 0):
            raise ValueError("Expected finite camera vertices with positive z")
        if scene is None:
            scene = mi.load_dict({"type": "scene", "mesh": _mesh(mi, xyz, faces)})
            params = mi.traverse(scene)
        else:
            if "mesh.vertex_positions" in params:
                params["mesh.vertex_positions"] = xyz.ravel()
            else:
                params["mesh.positions"] = mi.TensorXf32(xyz)
            params.update()

        # With positive depth, the projected vertices bound every triangle.
        uv = _project(xyz, k)
        x0, y0 = np.floor(uv.min(axis=0).clip(0, size)).astype(int)
        x1, y1 = np.ceil(uv.max(axis=0).clip(0, size)).astype(int)
        w, h = int(x1 - x0), int(y1 - y0)
        if w and h:
            i = dr.arange(mi.UInt32, w * h)
            u = mi.Float(i % w) + (float(x0) + 0.5)
            v = mi.Float(i // w) + (float(y0) + 0.5)
            dx, dy = _directions(u, v, k)
            ray = mi.Ray3f(mi.Point3f(0), dr.normalize(mi.Vector3f(dx, dy, 1)))
            # The closest hit supplies both depth ordering and the exact face ID.
            hit = scene.ray_intersect_preliminary(ray)
            a, b = hit.prim_uv
            ids = dr.select(hit.is_valid(), hit.prim_index, len(faces))
            dr.eval(ids, a, b)
            ids = np.asarray(ids).reshape(h, w)
            mask = ids < len(faces)
            tint = colors[ids[mask]] if face_regions is not None else colors
            roi = frame[y0:y1, x0:x1]
            # LLVM 15 on x86 cannot lower Dr.Jit's fminimum for this shader.
            a, b = (np.asarray(x).reshape(h, w)[mask] for x in (a, b))
            edge = np.minimum(np.minimum(a, b), 1 - a - b)
            weight = (0.58 + 0.42 * np.clip(edge * 24, 0, 1))[:, None]
            roi[mask] = np.rint(0.45 * roi[mask] + 0.55 * tint * weight)
        yield frame


def _video_frames(capture, count):
    for i in range(count):
        ok, frame = capture.read()
        if not ok:
            raise ValueError(f"Missing video frame {i} of {count}")
        yield frame
    if capture.grab():
        raise ValueError("Video longer than fit")


def render_overlay(
    source: Path, fit: dict, output: Path, face_regions: np.ndarray | None = None
) -> None:
    """Write PNG or silent 24 fps MP4, one fit frame per decoded source frame.

    Requires only vertices, triangles, K and size. For a combined mesh pass
    labels in the final triangle order. None uses the skin tint throughout.
    """
    fmt = source.suffix.lower()
    if fmt not in (".png", ".mp4") or output.suffix.lower() != fmt:
        raise ValueError("Expected matching PNG or MP4 paths")
    if not source.is_file() or source.resolve() == output.resolve():
        raise ValueError("Expected a local source and a separate output")
    vertices, _, size = _geometry(fit)
    if fmt == ".png" and len(vertices) != 1:
        raise ValueError("PNG requires exactly one fit frame")

    import cv2

    with NamedTemporaryFile(dir=output.parent, suffix=fmt, delete=False) as tmp:
        path = Path(tmp.name)
    try:
        if fmt == ".png":
            image = cv2.imread(
                str(source), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION
            )
            if image is None:
                raise ValueError("Cannot decode PNG")
            (frame,) = _overlay_frames(fit, face_regions, [image])
            if not cv2.imwrite(str(path), frame):
                raise OSError("Cannot write PNG")
        else:
            capture = cv2.VideoCapture(str(source))
            try:
                if not capture.isOpened():
                    raise ValueError("Cannot open MP4")
                frames = _video_frames(capture, len(vertices))
                command = [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-nostdin",
                    "-y",
                    "-f",
                    "rawvideo",
                    "-pix_fmt",
                    "bgr24",
                    "-s",
                    f"{size[0]}x{size[1]}",
                    "-r",
                    "24",
                    "-i",
                    "pipe:0",
                    "-an",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "veryfast",
                    "-crf",
                    "16",
                    "-pix_fmt",
                    "yuv444p" if np.any(size % 2) else "yuv420p",
                    str(path),
                ]
                with subprocess.Popen(command, stdin=subprocess.PIPE) as encoder:
                    for frame in _overlay_frames(fit, face_regions, frames):
                        encoder.stdin.write(memoryview(frame))
                if encoder.returncode:
                    raise subprocess.CalledProcessError(encoder.returncode, command)
            finally:
                capture.release()
        path.replace(output)
    finally:
        path.unlink(missing_ok=True)
