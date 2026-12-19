"""Offline-Gate für Phase 1. Herkunft der Messungen und Identität des Prüfers bleiben extern."""

import hashlib
import json
import math
import re

from capture import MIN_HOLDOUT_FRAMES
from matting import _MODEL_SHA256

_HASHES = ("captureSha256", "holdoutSha256", "renderSha256")
_MIN_SSIM = 0.85
_MAX_LPIPS = 0.20
_FIELDS = {
    "version",
    *_HASHES,
    "trainSha256",
    "photoSha256",
    "gpu",
    "width",
    "height",
    "frames",
    "elapsedMs",
    "peakVramBytes",
    "trainingSeconds",
    "synthetic",
    "draft",
    "yawMin",
    "yawMax",
    "holdoutYawMin",
    "holdoutYawMax",
    "withHands",
}
_VISUAL = {
    "naturalSkinHair": "Natürliche Haut und Haare",
    "teethLips": "Zähne und Lippen",
    "openHands": "Offene Hände",
    "stableTurns": "Stabile Drehungen nach links und rechts",
    "noFlicker": "Flackerfreie Wiedergabe",
}
_REVIEW_FIELDS = {"version", "reportSha256", *_VISUAL}


def report_digest(report: dict) -> str:
    """SHA-256 über kompaktes UTF-8-JSON mit sortierten Objektschlüsseln."""
    data = json.dumps(
        report,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )
    return hashlib.sha256(data.encode("utf-8")).hexdigest()


def _number(value) -> bool:
    return type(value) is int or (type(value) is float and math.isfinite(value))


def _check_hashes(report, reasons):
    seen = {}

    def check(field, value):
        if type(value) is not str or not re.fullmatch(r"[0-9a-fA-F]{64}", value):
            reasons.append(f"{field} fehlt oder ist kein gültiger SHA-256-Wert.")
            return
        first = seen.setdefault(value.lower(), field)
        if first != field:
            reasons.append(f"{field} und {first} haben denselben SHA-256-Wert.")

    for field in _HASHES:
        check(field, report.get(field))
    clips = 4 if report.get("withHands") is True else 3
    for field, low, high in (("trainSha256", clips, clips), ("photoSha256", 4, 6)):
        values = report.get(field)
        if type(values) is not list or not low <= len(values) <= high:
            count = str(low) if low == high else f"{low} bis {high}"
            reasons.append(f"{field} muss eine Liste mit {count} SHA-256-Werten sein.")
        if type(values) is list:
            for index, value in enumerate(values):
                check(f"{field}[{index}]", value)


def _check_replay(report, replay, reasons):
    if type(replay) is not dict:
        reasons.append("Lokaler Replay fehlt.")
        return
    if replay.get("gpu") != "NVIDIA GeForce RTX 5060 Ti":
        reasons.append("Replay auf der NVIDIA GeForce RTX 5060 Ti fehlt.")
    if any(
        type(replay.get(k)) is not int or replay[k] != report.get(k)
        for k in ("width", "height", "frames")
    ):
        reasons.append(
            "Replay und Bericht unterscheiden sich in Auflösung oder Bildzahl."
        )
    fps, peak = replay.get("fps"), replay.get("peakVramBytes")
    if not _number(fps) or fps < 35:
        reasons.append("Die lokale Wiedergabe erreicht keine 35 FPS.")
    if type(peak) is not int or not 0 < peak <= 2560 * 1024**2:
        reasons.append("Wiedergabe mit höchstens 2,5 GiB VRAM ist nicht belegt.")
    raw = replay.get("rawRgbSha256")
    if (
        replay.get("matchesOriginal") is not True
        or type(raw) is not str
        or not re.fullmatch(r"[0-9a-fA-F]{64}", raw)
    ):
        reasons.append("Bitgenauer Replay ist nicht belegt.")


def _check_metrics(report, metrics, reasons):
    if (
        type(metrics) is not dict
        or metrics.get("scope") != "maskedHoldout"
        or metrics.get("rvmSha256") != _MODEL_SHA256
        or type(metrics.get("overall")) is not dict
    ):
        reasons.append("Maskierte Holdout-Messung mit RVM fehlt.")
        return
    overall = metrics["overall"]
    frames = overall.get("frames")
    if type(frames) is not int or frames != report.get("frames") or frames < 2:
        reasons.append(
            "Bildzahl der Holdout-Messung stimmt nicht mit dem Bericht überein."
        )
        return
    for name in ("face", "mouth", "eyes", "foreground"):
        row = overall.get(name)
        if (
            type(row) is not dict
            or type(row.get("samples")) is not int
            or row["samples"] != frames
            or not _number(row.get("pixels"))
            or row["pixels"] < 1
        ):
            reasons.append(f"{name} ist nicht in allen Holdout-Bildern messbar.")
            continue
        pairs, flicker = row.get("temporalPairs"), row.get("temporalMae")
        if (
            type(pairs) is not int
            or not 0 < pairs < frames
            or not _number(flicker)
            or not 0 <= flicker <= 2
        ):
            reasons.append(f"Zeitliche Messung für {name} fehlt oder ist ungültig.")
        psnr, ssim, lpips = row.get("psnrDb"), row.get("ssim"), row.get("lpips")
        ratio = row.get("gradientRatio")
        if name == "foreground" and (not _number(ratio) or ratio < 0.70):
            reasons.append("Kantenstärke des Vordergrunds erreicht keine 70 Prozent.")
        if not _number(psnr) or not 0 <= psnr <= 120:
            reasons.append(f"PSNR für {name} fehlt oder ist ungültig.")
        if not _number(ssim) or not _MIN_SSIM <= ssim <= 1:
            reasons.append(f"SSIM für {name} muss mindestens {_MIN_SSIM} betragen.")
        if not _number(lpips) or not 0 <= lpips <= _MAX_LPIPS:
            reasons.append(f"LPIPS für {name} darf höchstens {_MAX_LPIPS} betragen.")


def evaluate(report: dict, review: dict | None, metrics=None, replay=None) -> list[str]:
    """Alle Sperrgründe des Holdout-Laufs. Nur eine leere Liste bedeutet Freigabe."""
    reasons = []
    if type(report) is not dict:
        reasons.append("Messbericht fehlt oder ist kein Objekt.")
        report = {}
    if any(type(key) is not str or key not in _FIELDS for key in report):
        reasons.append("Messbericht enthält unbekannte Felder.")
    if type(report.get("version")) is not int or report["version"] != 2:
        reasons.append("Freigabe erfordert einen Messbericht der Version 2.")
    if type(report.get("withHands")) is not bool:
        reasons.append("withHands muss ein boolescher Wert sein.")
    if report.get("synthetic") is not False:
        reasons.append("Echte Messdaten fehlen oder der Lauf ist synthetisch.")
    if report.get("draft") is not False:
        reasons.append(
            "Ein Entwurf oder ungeprüfter Aufnahmesatz kann nicht freigegeben werden."
        )
    if type(report.get("gpu")) is not str or not report["gpu"].strip():
        reasons.append("Angabe der Trainings-GPU fehlt.")
    _check_hashes(report, reasons)

    width, height = report.get("width"), report.get("height")
    if (
        type(width) is not int
        or type(height) is not int
        or sorted((width, height)) != [720, 1280]
    ):
        reasons.append(
            "Native Auflösung von 1280×720 oder 720×1280 Pixeln erforderlich."
        )
    frames, elapsed = report.get("frames"), report.get("elapsedMs")
    if type(frames) is not int or frames < MIN_HOLDOUT_FRAMES:
        reasons.append(
            f"Mindestens {MIN_HOLDOUT_FRAMES} echte Holdout-Frames sind erforderlich."
        )
    if not _number(elapsed) or elapsed <= 0:
        reasons.append("Positive Messdauer in Millisekunden (elapsedMs) fehlt.")
    peak = report.get("peakVramBytes")
    if type(peak) is not int or peak <= 0:
        reasons.append("Messung des VRAM-Spitzenwerts fehlt.")
    training = report.get("trainingSeconds")
    if not _number(training) or training <= 0:
        reasons.append("Positive Trainingsdauer in Sekunden fehlt.")
    for label, key in (("Drehclip", "yaw"), ("Holdout", "holdoutYaw")):
        left, right = report.get(key + "Min"), report.get(key + "Max")
        if not _number(left) or not -180 <= left <= -40:
            reasons.append(f"{label} belegt keine Drehung nach links bis −40°.")
        if not _number(right) or not 40 <= right <= 180:
            reasons.append(f"{label} belegt keine Drehung nach rechts bis +40°.")

    _check_metrics(report, metrics, reasons)
    _check_replay(report, replay, reasons)
    try:
        digest = report_digest(report)
    except (ValueError, TypeError, RecursionError):
        reasons.append("Der Bericht lässt sich nicht als kanonisches JSON darstellen.")
    else:
        for label, data in (
            ("Sichtprüfung", review),
            ("Messung", metrics),
            ("Replay", replay),
        ):
            if type(data) is dict and (
                type(data.get("reportSha256")) is not str
                or data["reportSha256"] != digest
            ):
                reasons.append(f"{label} ist nicht an den aktuellen Bericht gebunden.")

    if type(review) is not dict:
        reasons.append("Menschliche Sichtprüfung fehlt oder ist ungültig.")
        return reasons
    if any(type(key) is not str or key not in _REVIEW_FIELDS for key in review):
        reasons.append("Sichtprüfung enthält unbekannte Felder.")
    if type(review.get("version")) is not int or review["version"] != 1:
        reasons.append("Sichtprüfung muss Version 1 haben.")
    for field, label in _VISUAL.items():
        if field == "openHands" and report.get("withHands") is False:
            continue
        if review.get(field) is not True:
            reasons.append(f"{label} nicht bestätigt.")
    return reasons
