#!/usr/bin/env python3
"""Isolierter CUDA-Smoke mit synthetischen Bewegungsdaten. Kein Audio2Face."""

import ctypes as c
import json
import math
import statistics
import sys
import time

FEATURES = 16
RUNS = 100
RATE = 0.045
RIDGE = 0.012
TARGET = 4.0
# Bias, Szene, fünf normierte Bewegungsmittelwerte und fünf Änderungen.
X = (1, 0, 1, 0, 0, 0, 0.25, -0.5, 0.7, 0.1, 0.3, 0.1, 0.2, 0.4, 0.1, 0.2)
W = (3.0,) + tuple((i - 8) / 100 for i in range(1, FEATURES))

PTX = b"""
.version 6.0
.target sm_61
.address_size 64

.visible .entry train(
    .param .u64 data,
    .param .f64 target,
    .param .f64 rate,
    .param .f64 ridge
) {
    .reg .pred %p;
    .reg .u32 %i, %j;
    .reg .u64 %base, %ptr, %offset;
    .reg .f64 %x, %w, %sum, %y, %lr, %lambda, %grad, %penalty;

    ld.param.u64 %base, [data];
    ld.param.f64 %y, [target];
    ld.param.f64 %lr, [rate];
    ld.param.f64 %lambda, [ridge];
    mov.u32 %i, %tid.x;
    mov.u32 %j, 0;
    mov.f64 %sum, 0d0000000000000000;
dot:
    mul.wide.u32 %offset, %j, 8;
    add.u64 %ptr, %base, %offset;
    ld.global.f64 %x, [%ptr];
    ld.global.f64 %w, [%ptr+128];
    fma.rn.f64 %sum, %x, %w, %sum;
    add.u32 %j, %j, 1;
    setp.lt.u32 %p, %j, 16;
    @%p bra dot;

    mul.wide.u32 %offset, %i, 8;
    add.u64 %ptr, %base, %offset;
    ld.global.f64 %x, [%ptr];
    ld.global.f64 %w, [%ptr+128];
    sub.rn.f64 %sum, %sum, %y;
    mul.rn.f64 %penalty, %lambda, %w;
    setp.eq.u32 %p, %i, 0;
    @%p mov.f64 %penalty, 0d0000000000000000;
    fma.rn.f64 %grad, %sum, %x, %penalty;
    neg.f64 %lr, %lr;
    fma.rn.f64 %w, %lr, %grad, %w;
    st.global.f64 [%ptr+256], %w;
    ret;
}
"""


def predict(weights):
    return sum(w * x for w, x in zip(weights, X))


def reference():
    residual = predict(W) - TARGET
    return tuple(
        w - RATE * (residual * x + (RIDGE * w if i else 0.0))
        for i, (w, x) in enumerate(zip(W, X))
    )


def verify(result, expected):
    if len(result) != FEATURES or not all(map(math.isfinite, result)):
        raise ValueError("Ungültige GPU-Gewichte.")
    error = max(abs(a - b) for a, b in zip(result, expected))
    if error > 1e-10:
        raise ValueError(f"CPU/GPU-Abweichung zu groß: {error:.12g}")
    if abs(predict(result) - TARGET) >= abs(predict(W) - TARGET):
        raise ValueError("Der Trainingsschritt verbessert die Vorhersage nicht.")
    return error


def probe():
    start = time.perf_counter_ns()
    cuda = c.CDLL("libcuda.so.1")

    def call(name, *args):
        code = getattr(cuda, name)(*args)
        if code:
            message = c.c_char_p()
            cuda.cuGetErrorString(code, c.byref(message))
            detail = (message.value or b"Unbekannter Fehler").decode(errors="replace")
            raise RuntimeError(f"{name} ({code}): {detail}")

    dev, major, minor = c.c_int(), c.c_int(), c.c_int()
    ctx, module, kernel = c.c_void_p(), c.c_void_p(), c.c_void_p()
    name = c.create_string_buffer(256)
    free, total = c.c_size_t(), c.c_size_t()
    ptr = c.c_uint64()
    data = (c.c_double * (3 * FEATURES))(*X, *W, *([math.nan] * FEATURES))
    expected = reference()
    call("cuInit", 0)
    call("cuDeviceGet", c.byref(dev), 0)
    call("cuDeviceGetName", name, len(name), dev)
    call("cuDeviceGetAttribute", c.byref(major), 75, dev)
    call("cuDeviceGetAttribute", c.byref(minor), 76, dev)
    if (major.value, minor.value) < (6, 1):
        raise RuntimeError("Compute Capability 6.1 oder höher erforderlich.")
    call("cuCtxCreate_v2", c.byref(ctx), 0, dev)
    try:
        call("cuModuleLoadData", c.byref(module), PTX)
        call("cuModuleGetFunction", c.byref(kernel), module, b"train")
        call("cuMemAlloc_v2", c.byref(ptr), c.c_size_t(c.sizeof(data)))
        params = (ptr, c.c_double(TARGET), c.c_double(RATE), c.c_double(RIDGE))
        args = (c.c_void_p * len(params))(*(c.addressof(p) for p in params))
        output = (c.c_double * FEATURES)()
        dest = c.c_uint64(ptr.value + 2 * c.sizeof(output))

        def step():
            call("cuMemcpyHtoD_v2", ptr, data, c.c_size_t(c.sizeof(data)))
            call("cuLaunchKernel", kernel, 1, 1, 1, FEATURES, 1, 1, 0, None, args, None)
            call("cuCtxSynchronize")
            call("cuMemcpyDtoH_v2", output, dest, c.c_size_t(c.sizeof(output)))

        step()
        cold = (time.perf_counter_ns() - start) / 1e6
        error = verify(output, expected)
        call("cuMemGetInfo_v2", c.byref(free), c.byref(total))
        times = []
        for _ in range(RUNS):
            tick = time.perf_counter_ns()
            step()
            times.append((time.perf_counter_ns() - tick) / 1e6)
            error = max(error, verify(output, expected))
        return {
            "ok": True, "workload": "synthetic-motion-ridge-f64",
            "device": name.value.decode(errors="replace"),
            "compute_capability": f"{major.value}.{minor.value}",
            "memory_total_bytes": total.value, "memory_free_bytes": free.value,
            "buffer_bytes": c.sizeof(data), "max_abs_error": error,
            "prediction_before": predict(W), "prediction_after": predict(output),
            "cold_ms": cold, "warm_runs": RUNS,
            "warm_median_ms": statistics.median(times),
            "warm_p95_ms": sorted(times)[math.ceil(0.95 * RUNS) - 1],
        }
    finally:
        call("cuCtxDestroy_v2", ctx)


if __name__ == "__main__":
    try:
        print(json.dumps(probe(), allow_nan=False, ensure_ascii=False))
    except (OSError, AttributeError, RuntimeError, ValueError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)
