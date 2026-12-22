"""Manifest, coverage map and plot for the Take1 corpus (corpus phase 2).

Reads /data/take1/<clip>/ written by track_take.py, the studio-v2 learning run
in /studio for reference and the GNM head in /models for expression names.
Writes /data/manifest.json, /data/coverage.md and /data/coverage.png.
/data/prompts.md, if present, is appended to coverage.md.
"""

import json
from datetime import date
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
from safetensors import safe_open  # noqa: E402

from fit_head import load_head  # noqa: E402
from track_take import head_angles, landmark_error  # noqa: E402

DATA = Path("/data")
TAKE = DATA / "take1"
STUDIO = Path("/studio")
MODELS = Path("/models")
HEAD = MODELS / "gnm-v4/v4_0/gnm_head.npz"
FACE_BELOW = 0.42  # landmarks whose mean image height lies above 42 % of the frame are face

SCHWARZ = (
    "Emotion1", "Tela-2026-12-20T151154522-165102745125700", "blick_fokus", "erinnerung",
    "holdout", "idle_expr", "koerper", "model_blick", "speech", "speech2", "turns",
    "zunge_sprechen", "zunge_sprechen2",
)
WEINROT = (
    "bewegung_musik", "erinnerung_red", "figur_long_red", "figur_short_red", "kiss_red",
    "lalala_zunge_red", "vorstellung", "zuhoeren_red", "zwinkern_gespraech_red",
)
MISSING = "Tela-2026-12-20T155048361-167436554763200"  # in the brief, not in the Take1 folder

MAX_MISSING_SHARE = 0.03
MAX_MISSING_RUN = 6
MAX_MEDIAN_PX = 1.5
MAX_P95_PX = 10.0  # applied to face landmarks only, see analyse()
MAX_YAW_STEP_DEG = 15.0
YAW_TARGET = 60.0  # coverage goal for head turn, beyond the phase-2 minimum of 50 deg
PITCH_TARGET = 30.0  # assumption for the pitch goal, not from the concept
MIN_FRAMES_PER_BIN = 48  # two seconds at 24 FPS per 10-degree or per millimetre class


def stats(values):
    values = np.asarray(values, np.float64)
    p = np.percentile(values, [0, 5, 50, 95, 100])
    return {k: round(float(v), 2) for k, v in zip(("min", "p5", "p50", "p95", "max"), p)}


def analyse(name, outfit, errors, glr):
    entry = {"clip": name, "outfit": outfit, "role": "holdout" if name == "holdout" else "clip"}
    folder = TAKE / name
    if not (folder / "reprojection.json").is_file():
        if name == MISSING:
            reason = "Datei fehlt im Ordner Take1 (22 statt 23 Dateien), nicht getrackt"
        else:
            reason = errors.get(name, "kein Ergebnis")
        entry.update(accepted=False, reason=reason)
        return entry, None

    rep = json.loads((folder / "reprojection.json").read_text("utf-8"))
    derived = np.load(folder / "derived.npz")
    ok = derived["valid"].astype(bool)
    with safe_open(folder / "fit.safetensors", framework="numpy") as f:
        expression = f.get_tensor("expression")[ok]
        identity_sha = f.metadata()["identity"]
        fit = {key: f.get_tensor(key)[ok] for key in ("vertices", "K", "xy")}
    err = landmark_error(fit, glr)
    face = fit["xy"][:, :, 1].mean(axis=0) / rep["size"][1] <= FACE_BELOW
    face_p95 = float(np.percentile(err[:, face], 95))
    neck_p95 = float(np.percentile(err[:, ~face], 95))
    yaw = derived["yaw_deg"][ok]
    pitch = derived["pitch_deg"][ok]
    jaw_mm = derived["jaw_gap_m"][ok] * 1000.0
    tongue = derived["tongue_norm"][ok]
    expr_norm = np.linalg.norm(expression, axis=1)
    reproj = rep["reprojection"]

    reasons, notes = [], []
    missing_share = rep["missing_frames"] / rep["frames"]
    if missing_share > MAX_MISSING_SHARE:
        reasons.append(f"{missing_share:.1%} Bilder ohne Landmarken")
    if rep["longest_missing_run"] > MAX_MISSING_RUN:
        reasons.append(f"Lücke von {rep['longest_missing_run']} Bildern ohne Landmarken")
    if reproj["all"]["median_px"] > MAX_MEDIAN_PX:
        reasons.append(f"Residuum Median {reproj['all']['median_px']:.2f} px")
    if face_p95 > MAX_P95_PX:
        reasons.append(f"Gesicht-Residuum p95 {face_p95:.2f} px")
    if neck_p95 > MAX_P95_PX:
        notes.append(f"Hals/Dekolleté-Landmarken p95 {neck_p95:.1f} px (Hinweis, kein Ausschluss)")
    if rep["yaw_step_max_deg"] > MAX_YAW_STEP_DEG:
        reasons.append(f"Drehsprung {rep['yaw_step_max_deg']:.1f} Grad je Bild")
    if rep["size"] != [720, 1280]:
        notes.append(
            f"Bildgröße {rep['size'][0]}x{rep['size'][1]}: Sichtfeld {rep['fov_x_deg']:.1f} Grad "
            "statt 31.4 Grad, z-Translation nicht direkt mit 720x1280-Clips vergleichbar"
        )
    if name == "holdout":
        notes.append("Prüfclip-Kandidat, für Training nicht verwenden")

    entry.update(
        accepted=not reasons,
        reason="; ".join(reasons) if reasons else "bestanden",
        notes=notes,
        size=rep["size"],
        fps=rep["fps"],
        frames=rep["frames"],
        valid_frames=rep["valid_frames"],
        duration_s=round(rep["frames"] / rep["fps"], 2),
        track=f"take1/{name}/fit.safetensors",
        framing={"face_box_px": rep["face_box_px"], "fov_x_deg": round(rep["fov_x_deg"], 2)},
        residual={
            "all_median_px": round(reproj["all"]["median_px"], 3),
            "all_p95_px": round(reproj["all"]["p95_px"], 3),
            "face_median_px": round(float(np.median(err[:, face])), 3),
            "face_p95_px": round(face_p95, 3),
            "neck_p95_px": round(neck_p95, 3),
            "skin_p95_px": round(reproj["skin"]["p95_px"], 3),
            "lips_p95_px": round(reproj["lips"]["p95_px"], 3),
            "teeth_p95_px": round(max(reproj["upper_teeth"]["p95_px"], reproj["lower_teeth"]["p95_px"]), 3),
            "frame_median_p95_px": round(rep["frame_median_px"]["p95"], 3),
        },
        missing_frames=rep["missing_frames"],
        longest_missing_run=rep["longest_missing_run"],
        yaw_step_max_deg=round(rep["yaw_step_max_deg"], 2),
        yaw_deg=stats(yaw),
        pitch_deg=stats(pitch),
        jaw_gap_mm=stats(jaw_mm),
        tongue_norm=stats(tongue),
        expression_norm=stats(expr_norm),
    )
    bridge_path = folder / "bridge_metrics.json"  # written by combine_take.py, only for bridged clips
    if bridge_path.is_file():
        bridged = json.loads(bridge_path.read_text("utf-8"))
        entry["bridge"] = {
            "file": f"take1/{name}/tracks_gnm.safetensors",
            "before_face_p95_px": round(bridged["before_gnm_only"]["face"]["p95_px"], 3),
            "after_face_p95_px": round(bridged["after_bridge"]["face"]["p95_px"], 3),
            "before_neck_p95_px": round(bridged["before_gnm_only"]["neck"]["p95_px"], 3),
            "after_neck_p95_px": round(bridged["after_bridge"]["neck"]["p95_px"], 3),
            "neck_landmarks": bridged["before_gnm_only"]["neck"]["n_landmarks"],
            "shoulder": "nicht gemessen (keine GLR-Landmarken im Schulterbereich)",
        }
    arrays = {"yaw": yaw, "pitch": pitch, "jaw_mm": jaw_mm, "tongue": tongue, "expression": expression}
    return entry, (arrays, identity_sha)


def studio_reference():
    residual = {}
    for path in sorted((STUDIO / "overlay").glob("*.json")):
        whole = json.loads(path.read_text("utf-8"))["all"]
        residual[path.stem] = {"median_px": round(whole["median_px"], 3), "p95_px": round(whole["p95_px"], 3)}
    pose, yaw_video = {}, []
    for name in ("front", "left45", "right45", "portrait_34", "smile_teeth", "frown", "speech", "turns", "idle_expr"):
        with safe_open(STUDIO / "fits" / f"{name}.safetensors", framework="numpy") as f:
            rotations = f.get_tensor("rotations")
        yaw, pitch = head_angles(rotations)
        pose[name] = {"frames": len(rotations), "yaw_deg": stats(yaw), "pitch_deg": stats(pitch)}
        if name in ("speech", "turns", "idle_expr"):
            yaw_video.append(yaw)
    return residual, pose, np.concatenate(yaw_video)


def expression_names():
    return [str(n) for n in np.load(HEAD, allow_pickle=False)["expression_names"].tolist()]


def hist_rows(counts, edges, gap_mask, fmt):
    rows = []
    for i, count in enumerate(counts):
        label = f"{fmt(edges[i])} bis {fmt(edges[i + 1])}"
        rows.append(f"| {label} | {int(count)} | {'Lücke' if gap_mask[i] else ''} |")
    return rows


def coverage_md(arr, studio_yaw, names, prompts):
    yaw, pitch, jaw, tongue = arr["yaw"], arr["pitch"], arr["jaw_mm"], arr["tongue"]
    yaw_edges = np.arange(-90, 91, 10.0)
    yaw_counts = np.histogram(yaw, yaw_edges)[0]
    yaw_centres = (yaw_edges[:-1] + yaw_edges[1:]) / 2
    yaw_in = (yaw_edges[:-1] >= -YAW_TARGET) & (yaw_edges[1:] <= YAW_TARGET)
    yaw_gap = yaw_in & (yaw_counts < MIN_FRAMES_PER_BIN)
    pitch_edges = np.arange(-40, 41, 10.0)
    pitch_counts = np.histogram(pitch, pitch_edges)[0]
    pitch_centres = (pitch_edges[:-1] + pitch_edges[1:]) / 2
    pitch_in = (pitch_edges[:-1] >= -PITCH_TARGET) & (pitch_edges[1:] <= PITCH_TARGET)
    pitch_gap = pitch_in & (pitch_counts < MIN_FRAMES_PER_BIN)
    jaw_edges = np.linspace(*np.percentile(jaw, [0.5, 99.5]), 11)
    jaw_counts = np.histogram(jaw, jaw_edges)[0]
    jaw_gap = jaw_counts < MIN_FRAMES_PER_BIN
    tongue_edges = np.linspace(*np.percentile(tongue, [0.5, 99.5]), 11)
    tongue_counts = np.histogram(tongue, tongue_edges)[0]
    tongue_gap = tongue_counts < MIN_FRAMES_PER_BIN

    expr = arr["expression"]
    tongue_idx = {i for i, n in enumerate(names) if n.startswith("tongue")}
    variance = expr.var(axis=0)
    ranked = [i for i in np.argsort(variance)[::-1] if i not in tongue_idx][:2]
    expr_edges = [np.linspace(*np.percentile(expr[:, i], [0.5, 99.5]), 11) for i in ranked]
    expr_counts = [np.histogram(expr[:, i], e)[0] for i, e in zip(ranked, expr_edges)]

    gaps = []
    for c, count in zip(yaw_centres[yaw_gap], yaw_counts[yaw_gap]):
        gaps.append(f"Kopfdrehung um {c:+.0f} Grad (Klasse {c-5:+.0f} bis {c+5:+.0f}): {count} Bilder")
    for c, count in zip(pitch_centres[pitch_gap], pitch_counts[pitch_gap]):
        gaps.append(f"Kopfneigung um {c:+.0f} Grad: {count} Bilder")
    outside = {
        f"Drehung über +{YAW_TARGET:.0f} Grad": int((yaw > YAW_TARGET).sum()),
        f"Drehung unter -{YAW_TARGET:.0f} Grad": int((yaw < -YAW_TARGET).sum()),
        "Drehung über 70 Grad (beide Seiten)": int((np.abs(yaw) > 70).sum()),
        f"Neigung über +{PITCH_TARGET:.0f} Grad": int((pitch > PITCH_TARGET).sum()),
        f"Neigung unter -{PITCH_TARGET:.0f} Grad": int((pitch < -PITCH_TARGET).sum()),
    }
    gaps += [f"{label} außerhalb des Ziels: {n} Bilder" for label, n in outside.items() if n < MIN_FRAMES_PER_BIN]
    for i in np.flatnonzero(jaw_gap):
        gaps.append(f"Kieferöffnung {jaw_edges[i]:.1f} bis {jaw_edges[i+1]:.1f} mm: {jaw_counts[i]} Bilder")
    for i in np.flatnonzero(tongue_gap):
        gaps.append(f"Zungenaktivität {tongue_edges[i]:.3f} bis {tongue_edges[i+1]:.3f}: {tongue_counts[i]} Bilder")

    out = [
        "# Abdeckungskarte Take1",
        "",
        f"Stand {date.today().isoformat()}. Grundlage: alle akzeptierten Tracks ({len(yaw)} Bilder, "
        f"{len(yaw)/24:.0f} s). Lücke = Klasse innerhalb zum Ziel mit weniger als {MIN_FRAMES_PER_BIN} Bildern "
        f"(2 s). Ziel: Kopfdrehung bis ±{YAW_TARGET:.0f} Grad (Mindestziel aus Phase 2: ±50), Neigung bis "
        f"±{PITCH_TARGET:.0f} Grad (Annahme dieser Auswertung).",
        "",
        "",
        "## Kopfdrehung (Yaw) je 10 Grad",
        "",
        "| Klasse (Grad) | Bilder | Status |",
        "|---|---|---|",
        *hist_rows(yaw_counts, yaw_edges, yaw_gap, lambda v: f"{v:+.0f}"),
        "",
        f"Zum Vergleich Studio-v2 (Lernclips speech, turns, idle_expr): {len(studio_yaw)} Bilder, "
        f"Bereich {studio_yaw.min():.0f} bis {studio_yaw.max():.0f} Grad.",
        "",
        "## Kopfneigung (Pitch) je 10 Grad",
        "",
        "| Klasse (Grad) | Bilder | Status |",
        "|---|---|---|",
        *hist_rows(pitch_counts, pitch_edges, pitch_gap, lambda v: f"{v:+.0f}"),
        "",
        "## Kieferöffnung (Zahnabstand, mm)",
        "",
        "| Klasse (mm) | Bilder | Status |",
        "|---|---|---|",
        *hist_rows(jaw_counts, jaw_edges, jaw_gap, lambda v: f"{v:.1f}"),
        "",
        "## Zunge (Norm der 32 Zungenkoeffizienten)",
        "",
        "Nur die Gesamtnorm. Die Richtung der Zunge (etwa hinter den Schneidezähnen oder seitlich) ist hier nicht getrennt abgedeckt.",
        "",
        "| Klasse | Bilder | Status |",
        "|---|---|---|",
        *hist_rows(tongue_counts, tongue_edges, tongue_gap, lambda v: f"{v:.3f}"),
        "",
        "## Lücken",
        "",
        *[f"- {g}" for g in gaps],
        "",
        "## Ausdruck (zwei Komponenten mit der größten Streuung, ohne Zunge)",
        "",
        *[
            f"- `{names[i]}`: Std {expr[:, i].std():.2f}, p5 bis p95 "
            f"{np.percentile(expr[:, i], 5):.2f} bis {np.percentile(expr[:, i], 95):.2f} (Verteilung in `coverage.png`)"
            for i in ranked
        ],
        "",
    ]
    if prompts is not None:
        out += ["## Prompt-Vorschläge", "", prompts.strip(), ""]
    return "\n".join(out), {
        "yaw": (yaw_counts, yaw_edges),
        "pitch": (pitch_counts, pitch_edges),
        "jaw": (jaw_counts, jaw_edges),
        "tongue": (tongue_counts, tongue_edges),
        "expr": list(zip(expr_counts, expr_edges, [names[i] for i in ranked])),
        "gaps": gaps,
    }


def plot(hist, studio_yaw):
    fig, axes = plt.subplots(2, 3, figsize=(15, 8.5))
    counts, edges = hist["yaw"]
    ax = axes[0, 0]
    ax.bar((edges[:-1] + edges[1:]) / 2, counts, width=9, color="#4a6f8a", label="Take1 akzeptiert")
    ax.hist(studio_yaw, bins=edges, histtype="step", color="#b05a2c", linewidth=1.6, label="Studio-v2 Lernclips")
    ax.axvline(-YAW_TARGET, ls="--", c="grey")
    ax.axvline(YAW_TARGET, ls="--", c="grey")
    ax.set_title("Kopfdrehung (Grad)")
    ax.legend(fontsize=8)
    counts, edges = hist["pitch"]
    axes[0, 1].bar((edges[:-1] + edges[1:]) / 2, counts, width=9, color="#4a6f8a")
    axes[0, 1].set_title("Kopfneigung (Grad)")
    counts, edges = hist["jaw"]
    axes[0, 2].bar((edges[:-1] + edges[1:]) / 2, counts, width=(edges[1] - edges[0]) * 0.9, color="#4a6f8a")
    axes[0, 2].set_title("Kieferöffnung (mm)")
    counts, edges = hist["tongue"]
    axes[1, 0].bar((edges[:-1] + edges[1:]) / 2, counts, width=(edges[1] - edges[0]) * 0.9, color="#4a6f8a")
    axes[1, 0].set_title("Zunge (Norm)")
    for ax, (counts, edges, name) in zip(axes[1, 1:], hist["expr"]):
        ax.bar((edges[:-1] + edges[1:]) / 2, counts, width=(edges[1] - edges[0]) * 0.9, color="#4a6f8a")
        ax.set_title(name, fontsize=9)
    for ax in axes.flat:
        ax.grid(alpha=0.25)
        ax.set_ylabel("Bilder")
    fig.suptitle("Abdeckung Take1 (akzeptierte Tracks)")
    fig.tight_layout()
    fig.savefig(DATA / "coverage.png", dpi=110)


def main():
    errors = {}
    log = TAKE / "errors.log"
    if log.is_file():
        for line in log.read_text("utf-8").splitlines():
            row = json.loads(line)
            errors[row["clip"]] = row["error"]

    glr = load_head(HEAD)._glr_indices
    entries, accepted, identities = [], {}, set()
    for name, outfit in [(n, "schwarz") for n in SCHWARZ] + [(n, "weinrot") for n in WEINROT] + [(MISSING, "schwarz")]:
        entry, payload = analyse(name, outfit, errors, glr)
        entries.append(entry)
        if payload is not None:
            arrays, identity_sha = payload
            identities.add(identity_sha)
            if entry["accepted"]:
                accepted[name] = arrays
    if len(identities) != 1:
        raise ValueError(f"Expected one identity across tracks, found {identities}")

    residual, pose, studio_yaw = studio_reference()
    if accepted:
        merged = {k: np.concatenate([a[k] for a in accepted.values()]) for k in ("yaw", "pitch", "jaw_mm", "tongue", "expression")}
        prompts_file = DATA / "prompts.md"
        prompts = prompts_file.read_text("utf-8") if prompts_file.is_file() else None
        text, hist = coverage_md(merged, studio_yaw, expression_names(), prompts)
        (DATA / "coverage.md").write_text(text, encoding="utf-8")
        plot(hist, studio_yaw)

    manifest = {
        "generated": date.today().isoformat(),
        "identity_sha256": next(iter(identities)),
        "identity_source": ".local/creator20/gnm-01/dental/fixed/identity.safetensors (studio-v2, fixed)",
        "thresholds": {
            "max_missing_share": MAX_MISSING_SHARE,
            "max_missing_run": MAX_MISSING_RUN,
            "max_median_px": MAX_MEDIAN_PX,
            "max_face_p95_px": MAX_P95_PX,
            "face_landmarks_above_share_of_height": FACE_BELOW,
            "max_yaw_step_deg": MAX_YAW_STEP_DEG,
        },
        "studio_v2_residual_all_px": residual,
        "studio_v2_pose": pose,
        "accepted": sum(e["accepted"] for e in entries),
        "clips": entries,
    }
    (DATA / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False, allow_nan=False, default=float), encoding="utf-8")
    for e in entries:
        print(f"{e['clip']:44s} {'OK ' if e['accepted'] else 'NO '} {e['reason']}", flush=True)


if __name__ == "__main__":
    main()
