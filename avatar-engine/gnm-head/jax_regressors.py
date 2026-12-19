"""FP32 JAX execution of the two pinned Google flatbuffers for local CUDA.

Only these exact model hashes and signatures are supported. Google still handles
all crops, calibration, landmark decoding and conversion of rotation matrices.
"""

import hashlib
from pathlib import Path

import jax
import jax.numpy as jnp
import numpy as np
from ai_edge_litert import schema_py_generated as fb
from gnm.prediction.predictors.backends.base import ArraySpec, InferenceBackend
from model_cache import ASSETS, GLR, GMR

_NAMES = {v: k for k, v in vars(fb.BuiltinOperator).items() if type(v) is int}
_DTYPES = {0: np.float32, 2: np.int32, 3: np.uint8, 6: np.bool_}
_SIMPLE = {
    "MUL": jnp.multiply,
    "ADD": jnp.add,
    "DIV": jnp.divide,
    "ABS": jnp.abs,
    "EXP": jnp.exp,
    "LOG": jnp.log,
    "RSQRT": jax.lax.rsqrt,
    "SIN": jnp.sin,
    "COS": jnp.cos,
    "NEG": jnp.negative,
    "GELU": jax.nn.gelu,
    "SQUARE": jnp.square,
    "SOFTMAX": jax.nn.softmax,
    "SIGN": jnp.sign,
    "LESS": jnp.less,
    "LESS_EQUAL": jnp.less_equal,
    "GREATER_EQUAL": jnp.greater_equal,
    "RELU": jax.nn.relu,
    "MINIMUM": jnp.minimum,
    "MAXIMUM": jnp.maximum,
    "SELECT": jnp.where,
}


def _operation(op, kind, shape):
    def options(cls):
        value, raw = cls(), op.BuiltinOptions()
        value.Init(raw.Bytes, raw.Pos)
        return value

    if kind in _SIMPLE:
        return _SIMPLE[kind]
    if kind == "CAST":
        return lambda x: x.astype(jnp.float32)
    if kind == "RESHAPE":
        return lambda x, _: x.reshape(shape)
    if kind == "TRANSPOSE":
        return lambda x, order: jnp.transpose(x, tuple(order))
    if kind == "SUB":
        return (
            (lambda x, y: jax.nn.relu(x - y))
            if options(fb.SubOptions).FusedActivationFunction()
            else jnp.subtract
        )
    if kind == "MEAN":
        return lambda x, axes: jnp.mean(x, axis=tuple(axes.ravel()))
    if kind == "CONV_2D":
        return lambda x, w, b: (
            jax.lax.conv_general_dilated(
                x,
                w,
                (14, 14),
                "VALID",
                dimension_numbers=("NHWC", "OHWI", "NHWC"),
                precision=jax.lax.Precision.HIGHEST,
            )
            + b
        )
    if kind == "FULLY_CONNECTED":
        return lambda x, w, b: (
            jnp.matmul(
                x.reshape(-1, w.shape[-1]), w.T, precision=jax.lax.Precision.HIGHEST
            )
            + b
        ).reshape(shape)
    if kind == "BATCH_MATMUL":
        opts = options(fb.BatchMatMulOptions)
        ax, ay = opts.AdjX(), opts.AdjY()
        return lambda a, b: jnp.matmul(
            a.mT if ax else a, b.mT if ay else b, precision=jax.lax.Precision.HIGHEST
        )
    if kind == "CONCATENATION":
        axis = options(fb.ConcatenationOptions).Axis()
        return lambda *xs: jnp.concatenate(xs, axis=axis)
    if kind == "PACK":
        axis = options(fb.PackOptions).Axis()
        return lambda *xs: jnp.stack(xs, axis=axis)
    if kind == "SPLIT":
        count = op.OutputsLength()
        return lambda axis, x: jnp.split(x, count, axis=int(axis.item()))
    if kind == "SLICE":
        return lambda x, start, _: jax.lax.slice(x, tuple(start), tuple(start + shape))
    raise ValueError(f"Unknown regressor op {kind}")


class PinnedJax(InferenceBackend):
    @classmethod
    def from_path(cls, path, *, options=None):
        path = Path(path)
        if path.is_dir():
            path /= "model.tflite"
        group = {Path(p).name: p for p in (GLR, GMR)}[path.parent.name]
        size, digest = ASSETS[group + "/model.tflite"]
        if path.is_symlink() or path.stat().st_size != size:
            raise ValueError(f"{group}: invalid model size or link")
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"{group}: invalid SHA-256")
        return cls(
            data,
            "serving_default" if group == GLR else "inference_with_camera_to_image",
        )

    def __init__(self, data, signature):
        model = fb.Model.GetRootAsModel(data)
        self.name = signature
        (sig,) = [
            s
            for i in range(model.SignatureDefsLength())
            if (s := model.SignatureDefs(i)).SignatureKey().decode() == signature
        ]
        graph = model.Subgraphs(sig.SubgraphIndex())

        def tensors(count, getter):
            return {
                getter(i).Name().decode(): getter(i).TensorIndex() for i in range(count)
            }

        self.inputs = tensors(sig.InputsLength(), sig.Inputs)
        self.outputs = tensors(sig.OutputsLength(), sig.Outputs)
        # TFLite uses -1 for an absent optional bias.
        specs, fixed, weights, instructions = {}, {-1: 0.0}, {}, []
        for i in range(graph.TensorsLength()):
            t = graph.Tensors(i)
            shape = tuple(map(int, t.ShapeAsNumpy())) if t.ShapeLength() else ()
            dtype = np.dtype(_DTYPES[t.Type()])
            specs[i] = ArraySpec(shape=shape, dtype=dtype)
            value = model.Buffers(t.Buffer())
            # GMR stores large buffers after the flatbuffer, GLR uses inline data.
            if value.DataLength() or value.Size():
                raw = (
                    value.DataAsNumpy()
                    if value.DataLength()
                    else memoryview(data)[
                        value.Offset() : value.Offset() + value.Size()
                    ]
                )
                arr = np.frombuffer(raw, dtype).reshape(shape).copy()
                if dtype == np.float32:
                    weights[i] = jax.device_put(arr)
                else:
                    fixed[i] = arr
        self.specs = specs
        for i in range(graph.OperatorsLength()):
            op = graph.Operators(i)
            kind = _NAMES[model.OperatorCodes(op.OpcodeIndex()).BuiltinCode()]
            args, dest = tuple(op.InputsAsNumpy()), tuple(op.OutputsAsNumpy())
            if -1 in args and (kind != "FULLY_CONNECTED" or args[-1] != -1):
                raise ValueError(f"Unexpected optional input in {kind}")
            instructions.append(
                (args, dest, _operation(op, kind, specs[dest[0]].shape))
            )
        self.weights = weights

        def evaluate(params, images):
            values = {**fixed, **params, **images}
            for args, dest, fn in instructions:
                out = fn(*(values[j] for j in args))
                values.update(zip(dest, [out] if len(dest) == 1 else out, strict=True))
            return {key: values[i] for key, i in self.outputs.items()}

        self.evaluate = jax.jit(evaluate)

    @property
    def signature_names(self):
        return (self.name,)

    def get_input_spec(self, *, signature):
        if signature != self.name:
            raise ValueError(signature)
        return {k: self.specs[i] for k, i in self.inputs.items()}

    def get_output_spec(self, *, signature):
        if signature != self.name:
            raise ValueError(signature)
        return {k: self.specs[i] for k, i in self.outputs.items()}

    def __call__(self, inputs, *, signature):
        spec = self.get_input_spec(signature=signature)
        if inputs.keys() != spec.keys() or any(
            x.dtype != spec[k].dtype or x.shape != spec[k].shape
            for k, x in inputs.items()
        ):
            raise ValueError("Invalid input shape, type or signature")
        result = self.evaluate(
            self.weights, {self.inputs[k]: np.asarray(v) for k, v in inputs.items()}
        )
        return {k: np.asarray(v) for k, v in result.items()}
