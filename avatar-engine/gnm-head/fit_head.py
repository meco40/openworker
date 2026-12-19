"""Offline GNM Head v4.0 calibration and fixed-identity fitting (Python 3.12)."""

import json
from dataclasses import replace
from functools import partial
from pathlib import Path

import numpy as np

_ROLES = (
    "speech",
    "turns",
    "idle_expr",
    "front",
    "left45",
    "right45",
    "portrait_34",
    "smile_teeth",
    "frown",
)
_SHAPES = {
    "xy": (729, 2),
    "sigma": (729, 1),
    "identity": (253,),
    "expression": (383,),
    "rotations": (4, 3),
    "translation": (3,),
    "K": (3, 3),
}
_WINDOW = 65


def load_head(path):
    """Load local gnm-v4/v4_0/gnm_head.npz and the sibling GLR Large mapping."""
    from gnm.prediction import gnm_loader
    from gnm.shape import gnm_numpy

    path = Path(path)
    head = gnm_numpy.GNM.from_custom_file(path)
    if (
        head.version != gnm_numpy.GNMVersion.V4_0
        or head.variant != gnm_numpy.GNMVariant.HEAD
        or (head.identity_dim, head.expression_dim, head.num_joints) != (253, 383, 4)
    ):
        raise ValueError("Expected GNM Head v4.0")
    gnm_loader.register_fitter_vertex_groups(head)

    metadata = (
        path.parent.parent.parent / "glr-v4/v4_0/tflite/glr_head_large/metadata.json"
    )
    head._glr_indices = _glr_indices(
        json.loads(metadata.read_text("utf-8")), head.num_vertices
    )
    return head


def _glr_indices(metadata, num_vertices):
    # DenseLandmarksProcessor uses the GLR decoder's vertex order, including tongue.
    from gnm.prediction.predictors.metadata.inference_metadata import InferenceMetadata

    manifest = InferenceMetadata.from_proto_json_dict(metadata)
    tasks = [
        task.landmarks
        for signature in manifest.signatures
        if signature.signature_name == "serving_default"
        for task in signature.tasks
        if task.landmarks is not None
    ]
    if len(tasks) != 1:
        raise ValueError("Expected one GLR landmarks task in serving_default")
    indices = np.asarray(tasks[0].landmark_indices, dtype=np.int32)
    if indices.shape != (729,) or indices.min() < 0 or indices.max() >= num_vertices:
        raise ValueError("Invalid GLR v4 landmark indices")
    return indices


def _check_array(name, value, shape, dtype=np.float32):
    if (
        not isinstance(value, np.ndarray)
        or value.shape != shape
        or value.dtype != dtype
        or not np.isfinite(value).all()
    ):
        raise ValueError(
            f"{name} must be a finite {np.dtype(dtype)} array of shape {shape}"
        )


def _validate(pred):
    xy = pred.get("xy")
    if not isinstance(xy, np.ndarray) or xy.ndim != 3 or not xy.size:
        raise ValueError("Expected at least one frame with xy")
    count = xy.shape[0]
    for key, shape in _SHAPES.items():
        _check_array(key, pred.get(key), (count, *shape))
    _check_array("size", pred.get("size"), (2,), np.int32)
    if np.any(pred["size"] <= 0) or np.any(pred["sigma"] < 0):
        raise ValueError("Expected positive size and nonnegative sigma")
    k = pred["K"]
    if (
        np.any(k[:, (0, 1), (0, 1)] <= 0)
        or np.any(k[:, 1, 0] != 0)
        or np.any(k[:, 2] != (0, 0, 1))
    ):
        raise ValueError("Expected OpenCV K with positive focal lengths")
    return count


def solve_identity(gnm, training: dict[str, dict]) -> np.ndarray:
    """Joint calibration on all nine roles, with no temporal links or holdout."""
    if training.keys() != set(_ROLES):
        raise ValueError(f"Expected exactly these training roles: {_ROLES}")
    clips = [training[role] for role in _ROLES]
    counts = [_validate(clip) for clip in clips]
    # Reserve one slot per role in Google's 100-frame calibration budget.
    limit = 1 + (100 - len(clips)) // max(1, sum(n > 1 for n in counts))
    frames = [np.linspace(0, n - 1, min(n, limit), dtype=int) for n in counts]
    batch = {
        key: np.concatenate([clip[key][idx] for clip, idx in zip(clips, frames)])
        for key in _SHAPES
    }
    sizes = np.stack([clip["size"] for clip in clips])
    batch["size"] = np.repeat(sizes, [len(idx) for idx in frames], axis=0)
    seed = np.median(batch["identity"], axis=0)
    return _fit(gnm, batch, seed, calibrate=True)["identity"]


def _optimize(fitter, observations, initial):
    """Run each Google window on device. Copy its loss vector in one transfer."""
    import jax
    import jax.numpy as jnp
    from gnm.prediction.fitter import optimizer, sampling
    from gnm.prediction.fitter.losses import composite

    (stage,) = fitter.stages
    sampler = stage.sampler.setup(
        observations.num_frames,
        num_views=observations.num_views,
        num_people=observations.num_people,
    )
    if stage.early_stopping or not (
        isinstance(sampler, sampling.IdentitySampler)
        or isinstance(sampler, sampling.ChunkSampler)
        and sampler.steps_per_chunk == stage.num_steps
    ):
        raise ValueError("Expected a fixed-step GNM window")
    optimizer.validate_stage_config(stage, losses=fitter.losses, params=initial)
    losses = composite.configure_loss_terms(
        fitter.losses,
        disabled_terms=stage.disabled_terms,
        term_overrides=stage.overrides,
    )
    transform = optimizer.create_stage_optimizer(stage_config=stage, params=initial)
    update = optimizer.StepFn(
        forward_fn=fitter.forward_fn,
        losses=losses,
        optimizer_transform=transform,
        collection=observations,
        jit_compile=False,
    )

    @jax.jit
    def window(params, indices, start):
        def step(carry, number):
            output, state = update(*carry, number, indices)
            return (output.parameters, state), output.total_loss

        # Google resets Adam at each chunk and masks the frozen overlap.
        state = (params, transform.init(params))
        (params, _), history = jax.lax.scan(
            step, state, start + jnp.arange(stage.num_steps)
        )
        return params, history

    params = initial
    count = sampler.resolve_num_steps(stage.num_steps)
    for start in range(0, count, stage.num_steps):
        params, history = window(params, sampler(start), start)
        history = np.asarray(history)
        if not np.isfinite(history).all():
            raise FloatingPointError("Non-finite GNM fit loss")
        print(
            stage.name,
            start + stage.num_steps,
            "/",
            count,
            float(history[-1]),
            flush=True,
        )
    return params


def _fit(gnm, pred, identity, *, calibrate):
    from gnm.prediction.fitter import forward, parameters, sampling
    from gnm.prediction.fitter.camera import Camera
    from gnm.prediction.fitter.collection import Collection
    from gnm.prediction.fitter.correspondences import LandmarkCorrespondences
    from gnm.prediction.fitter.first_order_fitter import FirstOrderFitter
    from gnm.prediction.fitter.landmarks import Landmarks
    from gnm.prediction.fitter.losses.face_losses import build_face_loss
    from gnm.prediction.fitter.parameter_container import ParameterSharing
    from gnm.prediction.fitter.processors.landmark_weights import (
        OutOfFrameWeightsProcessor,
    )
    from gnm.prediction.fitter.scenarios import presets
    from gnm.shape import gnm_jax

    n = len(pred["xy"])
    # GMR already gives camera-space pose in metres. Keep fixed OpenCV extrinsics.
    camera = Camera.from_opencv(
        intrinsic_matrix=pred["K"][None, :, None],
        world_to_camera=np.eye(4, dtype=np.float32),
        image_size=np.broadcast_to(pred["size"], (n, 2))[None, :, None],
        intrinsics_sharing=ParameterSharing.PER_FRAME,
    )
    initial = parameters.FittingParameters.create(
        camera=camera,
        gnm=parameters.GNMParameters.create(
            identity=identity,
            optimize_identity=calibrate,
            # All 383 coefficients include 32 tongue components.
            expression=pred["expression"][None],
            rotations=pred["rotations"][None],
            translation=pred["translation"][None],
        ),
    )
    sigma = pred["sigma"][..., 0]
    if not calibrate:
        # Emphasize confident tooth contours. Leave uncertain or occluded points near baseline.
        teeth = gnm.vertex_group_mask("teeth")[gnm._glr_indices]
        sigma = sigma.copy()
        sigma[:, teeth] /= np.sqrt(1 + 3 / (1 + (sigma[:, teeth] / 1.5) ** 4))
    observations = Collection.create(
        landmarks=Landmarks.from_video(
            points=pred["xy"],
            correspondences=LandmarkCorrespondences.create(indices=gnm._glr_indices),
            weights=0.5 / np.square(np.maximum(sigma, 1e-3)),
        )
    )
    observations, initial = OutOfFrameWeightsProcessor().process(observations, initial)
    if not np.all(np.any(np.asarray(observations.weights) > 0, axis=-1)):
        raise ValueError("Frame without usable in-frame landmarks")

    calibration, temporal = presets.video_preset()
    if calibrate:
        stage = replace(calibration, sampler=sampling.IdentitySampler())
    else:
        # Two frozen frames carry velocity and acceleration across window edges.
        sampler = sampling.IdentitySampler()
        if n > _WINDOW:
            sampler = sampling.ChunkSampler(
                chunk_size=_WINDOW,
                overlap=2,
                freeze_overlap=True,
                steps_per_chunk=temporal.num_steps,
            )
        stage = replace(
            temporal,
            sampler=sampler,
            disabled_terms=presets.TEMPORAL_TERM_NAMES if n == 1 else (),
        )
    fitter = FirstOrderFitter(
        stages=(stage,),
        forward_fn=partial(
            forward.landmark_fitting_forward, gnm_jnp=gnm_jax.GNM.from_gnm(gnm)
        ),
        losses=build_face_loss(gnm),
    )
    result = _optimize(fitter, observations, initial)
    fitted = {}
    for key, value in result.gnm.as_dict(broadcast_identity=False).items():
        array = np.array(value[0, :, 0], dtype=np.float32)
        if not np.isfinite(array).all():
            raise FloatingPointError(f"Non-finite fitted {key}")
        fitted[key] = array.reshape(253) if key == "identity" else array
    return fitted


def fit_sequence(gnm, pred: dict, identity: np.ndarray) -> dict:
    """Fit one photo or contiguous clip, including holdout, keeping identity fixed."""
    count = _validate(pred)
    _check_array("identity", identity, (253,))
    fitted = _fit(gnm, pred, identity, calibrate=False)
    if not np.array_equal(fitted["identity"], identity):
        raise RuntimeError("GNM fitter changed the fixed identity")
    vertices = np.empty((count, gnm.num_vertices, 3), dtype=np.float32)
    for start in range(0, count, _WINDOW):
        block = slice(start, min(start + _WINDOW, count))
        vertices[block] = gnm(
            identity=np.broadcast_to(identity, (block.stop - start, 253)),
            expression=fitted["expression"][block],
            rotations=fitted["rotations"][block],
            translation=fitted["translation"][block],
        )
        if not np.isfinite(vertices[block]).all() or np.any(vertices[block, :, 2] <= 0):
            raise FloatingPointError(
                "Expected finite OpenCV vertices at positive depth"
            )
    return {
        **{key: pred[key] for key in ("xy", "sigma", "K", "size")},
        **fitted,
        "vertices": vertices,
        "triangles": np.asarray(gnm.triangles, dtype=np.int32),
    }
