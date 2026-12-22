"""Regression tests for the Studio v2 live path, no personal assets required."""

import io
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import torch

from actor_gnm import (
    EYE_H,
    EYE_W,
    EYELIDS,
    INNER_LIP,
    MOUTH_H,
    MOUTH_W,
    OUTER_LIP,
    Avatar,
    ExpressionGuide,
    ExpressionPose,
    GeometryAvatar,
    Smile,
    StabilizedGuide,
    aperture,
    dental_base,
    expression_data,
    expression_features,
    expression_kernel,
    eye_guide,
    eye_pair,
    follow_face,
    frame_landmarks,
    guide_binding,
    head_shift,
    mouth_guide,
    open_lips,
    oral_detail,
    oral_features,
    oral_shader,
    oral_surface,
    steer,
    surface_features,
    surface_shader,
    tongue_light,
)
from calibrate_live import portrait_view
from camera_rig import (
    Landmarks,
    descriptor,
    face_corner,
    face_zones,
    fit_camera,
    predict,
    select_view,
)
from fit_actor import vertical
from fit_live import contrast_loss
from fit_turn import (
    detail_centers,
    field_centers,
    load_raft,
    open_views,
    transition_samples,
)
from landmark_fit import Alignment, marker_binding
from live_gnm import (
    CameraFrames,
    compact_features,
    connected_background,
    pump,
    read_raw,
)
from live_shell import FastFit, Fitter
from measure_live import FRAMES, evaluation_frame, regions, ssim, summarize
from teacher_detail import StyleUNet
from turn_gnm import (
    LiveControl,
    MotionGuide,
    PoseCurve,
    Shoulders,
    TurnRig,
    blink_phase,
    bracket,
    eye_mask,
    follow_yaw,
    lid_gap,
    local_weights,
    rgb8,
    sparse_control,
    strand_lag,
    training_indices,
    yaw_signal,
)


class ActorTest(unittest.TestCase):
    def test_only_the_yuv_encoder_needs_a_black_level_offset(self):
        image = torch.tensor([0.0, 0.4, 1.0])
        np.testing.assert_array_equal(rgb8(image.clone()), [0, 102, 255])
        np.testing.assert_array_equal(rgb8(image, yuv=True), [1, 103, 255])

    def test_oral_detail_sees_tongue_and_cannot_paint_outside_lips(self):
        layer = torch.full((3, 24, 32), 0.4)
        features = torch.zeros(18, 24, 32)
        features[10] = 1
        guide = torch.ones(8, 24, 32)
        guide[-1, :, :10] = 0
        x = oral_features(layer, features, guide, torch.zeros(5, 24, 32))
        self.assertEqual(x.shape, (16, 24, 32))
        torch.testing.assert_close(x[8], features[10])
        refined = oral_detail(oral_shader(), x[None])[0]
        torch.testing.assert_close(refined[..., :10], layer[..., :10])
        self.assertTrue((refined - layer).abs().max() <= 0.19)

    def test_oral_detail_fades_when_teeth_are_hidden_in_profile(self):
        x = torch.ones(3, 16, 24, 152)
        x[:, :3] = 0.4
        x[0, 4, :, 48:] = 0
        x[1, 4, :, 90:] = 0
        net = torch.nn.Conv2d(16, 3, 1).eval()
        torch.nn.init.zeros_(net.weight)
        torch.nn.init.ones_(net.bias)
        result = oral_detail(net, x)
        torch.testing.assert_close(result[0], x[0, :3])
        a, b, c = result[:, 0, 12, 24]
        self.assertTrue(a < b < c)

    def test_tongue_projection_respects_lips_and_dental_occlusion(self):
        rgb = torch.zeros(3, 32, 48)
        features = torch.zeros(18, 32, 48)
        guide = torch.ones(8, 32, 48)
        guide[0, :8] = 0
        guide[4, :, :12] = 0
        dental = torch.zeros(8, 32, 48)
        dental[5:, 4:24] = 1
        dental[0, 24:] = 1
        x = oral_features(rgb, features, guide, dental)
        self.assertEqual(x.shape, (23, 32, 48))
        torch.testing.assert_close(
            x[:16], oral_features(rgb, features, guide, dental[:5])
        )
        light = x[16:19]
        self.assertFalse(
            light[:, :8].any() or light[:, 24:].any() or light[:, :, :12].any()
        )
        self.assertTrue(light[:, 8:24, 12:].all())
        self.assertEqual(oral_detail(oral_shader(23), x[None])[0].shape, rgb.shape)

    def test_tongue_light_only_reaches_a_visible_raised_blade(self):
        x = torch.zeros(23, 32, 48)
        mouth = torch.full((3, 32, 48), 0.1)
        x[16, 5, 6] = x[18, 5, 6] = 1
        torch.testing.assert_close(tongue_light(mouth, x), mouth)
        x[16, 9:24, 12:32] = 1
        torch.testing.assert_close(tongue_light(mouth, x), mouth)
        x[18] = 0.4 * x[16]
        result = tongue_light(mouth, x)
        self.assertGreater(result[0, 16, 22], 0.3)
        self.assertTrue(torch.equal(result[:, x[16] == 0], mouth[:, x[16] == 0]))
        x[17] = x[16]
        torch.testing.assert_close(tongue_light(mouth, x), mouth)

    def test_surface_keeps_teeth_tongue_and_every_antialiased_edge(self):
        net = surface_shader().eval()
        # Force a nonzero residual across the entire patch.
        with torch.no_grad():
            for value in net.parameters():
                value.zero_()
            net[-1].bias.fill_(0.5)
        mouth = torch.full((3, 32, 48), 0.4)
        guide = torch.zeros(23, 32, 48)
        guide[3, 12:20, 17:31] = 1
        guide[3, 11, 17:31] = 0.0001
        guide[4, 6:26, 10:38] = 1
        guide[5, 2:30, 3:45] = 1
        features = torch.full((18, 32, 48), 0.5)
        values = surface_features(mouth, guide, features)
        self.assertEqual(values.shape, (16, 32, 48))
        result = oral_surface(net, values[None])[0]
        keep = (guide[3] > 0) | (guide[5] == 0)
        self.assertTrue(torch.equal(mouth[:, keep], result[:, keep]))
        self.assertTrue((result[:, 6, 9] > mouth[:, 6, 9]).all())
        guide[5] = 0
        values = surface_features(mouth, guide, features)
        self.assertTrue(torch.equal(oral_surface(net, values[None])[0], mouth))

    def test_skin_exposure_fades_when_normals_turn_away(self):
        net = surface_shader().eval()
        with torch.no_grad():
            for value in net.parameters():
                value.zero_()
        x = torch.full((2, 16, 32, 48), 0.5)
        x[:, 6:8] = 0
        x[:, 7, 9:23, 13:35] = 1
        x[:, 8] = 1
        x[:, 9:12, :, ::2] += 0.04
        x[1, 14] = 0.76
        y = oral_surface(net, x)
        self.assertGreater(y[0, 0, 7, 5], 0.5)
        self.assertLess(y[1, 0, 7, 5], 0.5)

    def test_expression_does_not_change_the_skull_pose(self):
        random = np.random.default_rng(42)
        points = random.normal(350, 60, (478, 2)).astype("f")
        upper = [158, 159, 160, 385, 386, 387]
        lower = [153, 145, 144, 380, 374, 373]
        points[upper] = points[lower] - [0, 21]
        modes = random.normal(0, 0.01, (40, 478, 3)).astype("f")
        modes[0, :, 1] = 0
        modes[0, upper, 1] = 14
        views = np.stack([points + [8 * i, 0] for i in range(-4, 5)]).astype("f")
        geometry = SimpleNamespace(basis=modes, mean=points)
        guide = ExpressionGuide(views.reshape(9, -1), np.arange(9), geometry)
        self.assertIsNone(guide.locate(points))
        blink = points + modes[0, :, 1, None] * np.float32([0, 1])
        z, eyes, lips = guide.locate(blink)
        self.assertAlmostEqual(z, 4.0, places=3)
        self.assertEqual((eyes, lips), (1.0, 0.0))
        for i in [*range(5, 9), *range(7, 0, -1), *([1] * 24), 1.4, 1.8]:
            q = blink + np.float32([(i - 4) * 8, 0])
            self.assertAlmostEqual(guide.locate(q)[0], i, places=2)
        guide.reset()
        self.assertIsNone(guide.locate(points + np.float32([65, 19])))

    def test_eye_guide_follows_the_lids_and_skips_an_occluded_eye(self):
        p = np.full((478, 2), [339, 401], "f")
        t = np.arange(16) * np.pi / 8
        p[list(EYELIDS[0])] += np.c_[-32 * np.cos(t), -10 * np.sin(t)]
        p[469:473] += np.float32([[13, 0], [0, -12], [-13, 0], [0, 12]])
        roi = np.s_[112:624, 123:555]
        areas, g = eye_guide(p, roi)
        self.assertEqual(g.shape, (2, 11, EYE_H, EYE_W))
        self.assertTrue(((0 <= g) & (g <= 1)).all())
        self.assertEqual(g[1, -1].max(), 0)
        self.assertGreater(g[0, 0].sum(), 900)
        self.assertEqual(g[0, 2, EYE_H // 2, EYE_W // 2], 1)
        batch = eye_pair(torch.zeros(5, 512, 432), areas)
        self.assertEqual(batch.shape, (2, 5, EYE_H, EYE_W))
        p[list(EYELIDS[0]), 1] = 401
        _, shut = eye_guide(p, roi)
        self.assertLess(shut[0, 0].sum(), 0.2 * g[0, 0].sum())

    def test_contrast_loss_is_local_and_invariant_to_exposure_offset(self):
        x = torch.zeros(1, 3, 112, 112)
        x[:, :, :, 56:] = 0.4
        self.assertAlmostEqual(contrast_loss(x, x + 0.25).item(), 0, places=5)
        self.assertGreater(contrast_loss(x, x * 0.5).item(), 0.0001)

    def test_guide_holds_when_still_and_releases_unfamiliar_expressions(self):
        ctrl = np.repeat((np.arange(12, dtype="f") * 4)[:, None], 1090, axis=1)
        g = MotionGuide(ctrl[:, :956], np.arange(len(ctrl)))
        for k in (0, 1, 2.2, 2.2, 2.2, 1.3, 1, 0):
            p = np.full((478, 2), 4 * k, "f")
            pos, trust = g.locate(p)
            self.assertAlmostEqual(pos, k, places=4)
            self.assertEqual(trust, 1.0)
        p[:, 1] += 19
        self.assertEqual(g.locate(p)[1], 0.0)
        self.assertIsNone(g.speed)

    def test_camera_drift_preserves_pose_and_stationary_hair(self):
        random = np.random.default_rng(451)
        base = random.normal(0, 60, (478, 2)) + [360, 400]
        turn = random.normal(0, 1, (478, 2))
        poses = np.stack([base + i * turn for i in range(-9, 10, 2)]).astype("f")
        markers = poses.reshape(len(poses), -1)
        samples = np.arange(len(poses)) * 2
        g = StabilizedGuide(markers, samples)
        offset = np.array([8, -5], "f")
        for i, p in enumerate(poses):
            pt = (p - 360) * 1.025 + 360 + offset
            z, trust = g.locate(pt)
            self.assertEqual(trust, 1.0)
            self.assertAlmostEqual(z, i, places=3)
            self.assertEqual(g.locate(pt + offset), (z, trust))
        g.reset()
        self.assertEqual(g.locate(poses[3]), (3.0, 1.0))
        other = poses[3] + random.normal(0, 20, poses[3].shape).astype("f")
        self.assertEqual(g.locate(other)[1], 0)
        with self.assertRaises(ValueError):
            StabilizedGuide(np.zeros_like(markers), samples)

    def test_camera_metric_belongs_to_the_calibrated_sweep(self):
        points = np.random.default_rng(42).normal(350, 55, (11, 478, 2)).astype("f")
        markers = points.reshape(11, -1)
        samples = np.arange(11) * 2
        projection = torch.eye(956, 24)
        keys = StabilizedGuide.descriptor(points)[0][:, :24]
        learned = {
            "binding": torch.from_numpy(guide_binding(points, samples)),
            "projection": projection,
            "centers": torch.from_numpy(keys.astype("f")),
        }
        g = StabilizedGuide(markers, samples, learned)
        for k in (3, 4, 5, 4, 3):
            self.assertEqual(g.locate(points[k] + 4), (float(k), 1.0))
        with self.assertRaises(ValueError):
            StabilizedGuide(markers[::-1], samples, learned)
        with self.assertRaises(ValueError):
            StabilizedGuide(markers, samples, {**learned, "centers": projection})

    def test_similar_profiles_use_the_prior_only_to_break_a_tie(self):
        x = np.array([0, 5, 12, 16, 12, 5, 0], dtype="f")
        curve = PoseCurve(np.stack((x, 2 * x), 1))
        j, t, _ = curve.locate(np.array([5, 10]), 4.9)
        self.assertAlmostEqual(j + t, 5.0)
        j, t, _ = curve.locate(np.array([16, 32]), 1.2)
        self.assertAlmostEqual(j + t, 3.0)

    def test_mouth_guide_uses_bounded_subpixel_geometry(self):
        points = np.full((478, 2), [360, 420], "f")
        angles = np.arange(20) * np.pi / 10
        loop = np.column_stack([-np.cos(angles), -np.sin(angles)])
        points[OUTER_LIP] += [67, 23] * loop
        points[INNER_LIP] += [58, 9] * loop
        for top, left in [(120, 132), (371, 318), (201, 9)]:
            roi = np.s_[top : top + 512, left : left + 432]
            slices, g = mouth_guide(points, roi)
            self.assertEqual(g.shape, (8, MOUTH_H, MOUTH_W))
            self.assertTrue(np.all((g >= 0) & (g <= 1)))
            self.assertGreater(g[1].sum(), g[0].sum())
            self.assertTrue(
                all(
                    0 <= a.start < a.stop <= b
                    for a, b in zip(slices, [512, 432], strict=True)
                )
            )
            self.assertAlmostEqual(
                g[-1, 420 - top - slices[0].start, 360 - left - slices[1].start], 1.0
            )

    def test_occluded_lip_corner_cannot_cut_across_the_profile(self):
        angles = np.arange(20) * np.pi / 10
        loop = np.column_stack([-np.cos(angles), -np.sin(angles)])
        roi = np.s_[100:612, 110:542]
        for side in (-1, 1):
            points = np.full((478, 2), [360, 420], "f")
            for ring, height in ((INNER_LIP, 12), (OUTER_LIP, 23)):
                points[ring] += loop * [42, height]
                # The hidden corner projects between the middle and the near corner.
                points[ring[0 if side == 1 else 10], 0] += 65 * side
            area, mask = mouth_guide(points, roi)
            row = 420 - roi[0].start - area[0].start
            col = 360 + 5 * side - roi[1].start - area[1].start
            self.assertGreater(mask[0, row, col], 0.99)
            self.assertEqual(mask[0, row + 20, col], 0)
            # A curved but sealed mouth must not acquire a triangular opening.
            points[INNER_LIP, 1] = 420 + 11 * loop[:, 1] ** 2
            area, sealed = mouth_guide(points, roi)
            row = 425 - roi[0].start - area[0].start
            col = 360 + 5 * side - roi[1].start - area[1].start
            self.assertLess(sealed[0, row, col], 0.01)

    def test_profile_lip_blend_cannot_reach_the_crop_edge(self):
        points = np.full((478, 2), [299, 440], "f")
        points[61] -= [10, 4]
        points[291] += [10, 4]
        _, guides = mouth_guide(points, np.s_[100:612, 110:542])
        blend = guides[-1]
        self.assertEqual(blend.max(), 1)
        self.assertEqual(blend[[0, -1]].max(), 0)
        self.assertEqual(blend[:, [0, -1]].max(), 0)
        self.assertEqual(blend[MOUTH_H // 2 - 67, MOUTH_W // 2], 0)

    def test_teeth_stay_behind_lips_and_invisible_when_closed(self):
        image = torch.full((3, 7, 9), 0.25)
        guide = torch.zeros(8, 7, 9)
        guide[0, 2:4, 3:7] = 1
        teeth = torch.zeros(5, 7, 9)
        teeth[0] = 1
        teeth[2] = 0.9
        self.assertTrue(torch.equal(dental_base(image, guide, teeth), image))
        guide[4] = 0.35
        out = dental_base(image, guide, teeth)
        self.assertTrue(torch.equal(out > image, guide[:1].bool().expand_as(image)))

    def test_open_lips_hide_the_neutral_pose_without_whitening_the_skin(self):
        image = torch.full((3, 32, 48), 0.2)
        guide = torch.zeros(8, 32, 48)
        guide[:2, 8:24, 8:40] = 1
        teeth = torch.zeros(5, 32, 48)
        teeth[0] = 1
        teeth[2] = 0.8
        mask = torch.zeros_like(guide[:1])
        color, alpha = open_lips(image, guide, mask, teeth)
        self.assertTrue(torch.equal(color, image) and torch.equal(alpha, mask))
        guide[4] = 0.6
        color, alpha = open_lips(image, guide, mask, teeth)
        self.assertAlmostEqual(alpha[0, 16, 24].item(), 1.0)
        self.assertEqual(alpha[0, 0, 0].item(), 0.0)
        self.assertGreater(color[0, 16, 24].item(), 0.4)
        self.assertTrue(torch.equal(color[:, 0], image[:, 0]))
        bright = image + 0.5
        self.assertTrue(torch.equal(open_lips(bright, guide, mask, teeth)[0], bright))

    def test_change_axis_through_common_rest(self):
        for sign in (-1, 1):
            self.assertEqual(steer(0.8 * sign, 0.03, 0, 20 * sign), (False, 0.8 * sign))
            self.assertEqual(steer(0.8 * sign, 0.03, 22 * sign, 0), (True, 22 * sign))
            for eps in (-0.001, 0.001):
                tilt, z = steer(0.8 * sign, 0.03, 20 * sign, 10.8 + eps)
                self.assertEqual(tilt, eps < 0)
                self.assertAlmostEqual(z, 0 if tilt else 0.03, places=5)
        self.assertEqual(steer(0.02, 0.03, 1, 1), (False, 0.03))

    def test_tilt_preserves_order_at_the_hairline(self):
        k = torch.tensor([[1280.0, 0, 360], [0, 1280, 640], [0, 0, 1]])
        y, x = torch.meshgrid(torch.arange(640), torch.arange(360), indexing="ij")
        grid = torch.stack((2 * x + 0.5, 2 * y + 0.5), 2)
        rig = SimpleNamespace(sampling=grid, k=k, inv=torch.linalg.inv(k).T)
        points = torch.zeros((320, 180, 4))
        points[..., 2] = 0.635
        points[:150, 36:144, 2] = 0.48
        neutral = torch.eye(3, 4)
        for deg in (-15, 15):
            theta = np.deg2rad(deg)
            c, s = np.cos(theta), np.sin(theta)
            change = torch.tensor(
                [
                    [1.0, 0.0, 0.0, 0.0],
                    [0.0, c, -s, 0.52 * s],
                    [0.0, s, c, 0.52 * (1 - c)],
                ],
                dtype=torch.float32,
            )
            flow = Avatar._reproject(
                rig,
                points,
                neutral,
                torch.zeros_like(grid),
                change,
                torch.zeros(3, 180, 180),
            )
            depth_line = (flow + grid)[34:125, 180, 1]
            self.assertGreater(torch.diff(depth_line).min().item(), 0.5)

    def test_pitch_keys_span_the_sweep_and_include_neutral(self):
        angles = np.r_[0, np.linspace(-31, 19, 51), 0]
        with patch("fit_actor.pitch_angles", return_value=angles):
            keep = vertical(None, None, None)
        self.assertEqual((keep[0], keep[-1]), (1, 51))
        self.assertIn(0, keep)
        self.assertTrue((np.diff(angles[keep]) >= 2.8).all())
        with (
            patch("fit_actor.pitch_angles", return_value=angles * 0.2),
            self.assertRaises(ValueError),
        ):
            vertical(None, None, None)

    def test_camera_size_does_not_change_expression(self):
        rng = np.random.default_rng(411)
        p = rng.normal(size=(478, 2)).astype("f") * 70 + 360
        self.assertIs(frame_landmarks(p), p)
        small = frame_landmarks((p - 360) * 0.55 + 230)
        self.assertEqual(small.dtype, np.float32)
        x = expression_features(np.stack([p, small]))
        self.assertEqual(x.shape, (2, 1006))
        np.testing.assert_allclose(x[1], x[0], atol=0.001)
        self.assertGreater(aperture(p).min(), 0)
        values = expression_kernel(x, x)
        np.testing.assert_allclose(values, values.T)
        self.assertTrue(np.isfinite(values).all())

    def test_expression_at_a_profile_keeps_the_calibrated_camera(self):
        points = np.random.default_rng(411).normal(0, 70, (478, 2)).astype("f")
        points += np.float32([506, 400])
        self.assertIsNot(frame_landmarks(points), points)
        a = Avatar.__new__(Avatar)
        a.outline = False
        a.guide = SimpleNamespace(locate=lambda p: (0.0, 0.0))
        a.expression = SimpleNamespace(locate=lambda p: (p[1, 0], 0.0, 0.0))
        a.turn = SimpleNamespace(pose=lambda z: z)
        _, position, trust, target = a.control(points)
        self.assertEqual(position, points[1, 0])
        self.assertEqual(trust, 1.0)
        self.assertIs(target, points)

    def test_actor_holds_without_a_valid_camera_face(self):
        a = Avatar.__new__(Avatar)
        a.guide = a.last_pose = a.outline = a.expression = None
        a.missing = a.bridged = a.unsupported = 0
        a.n = 7
        a.curve = PoseCurve(np.arange(7, dtype="f")[:, None])
        a.keys = np.arange(-3, 4)
        a.path = np.arange(21, dtype="f").reshape(7, 1, 3)
        a.yaw = True
        a.landmarks = lambda g: None
        gray = np.zeros((1280, 720), np.uint8)
        first = a.track(gray)
        np.testing.assert_array_equal(first[0][1], a.path[3])
        self.assertEqual(a.missing, 1)
        for value in (np.nan, 1.0, 1e10):
            a.landmarks = lambda g, v=value: np.full((478, 2), v, "f")
            a.landmarks.lost = 0
            self.assertIs(a.track(gray), first)
        self.assertEqual(a.unsupported, 3)
        self.assertIsNone(frame_landmarks(np.ones((468, 2), "f")))
        self.assertIsNone(frame_landmarks(np.ones((478, 2), np.uint8)))

    def test_contour_falls_back_to_free_motion_without_copying_pixels(self):
        a = Avatar.__new__(Avatar)
        a.outline = True
        a.expression = None
        a.guide = MotionGuide(np.zeros((7, 1090), "f"), np.arange(7), 8.0)
        a.drive = lambda p: p
        p = np.random.default_rng(128).normal(0, 74, (478, 2)).astype("f") + np.float32(
            [360, 400]
        )
        controls = sparse_control(np.zeros((1280, 720), np.uint8), p)
        free, guided, trust, signal = a.control(controls)
        np.testing.assert_array_equal(free, p)
        self.assertIsNone(guided)
        self.assertEqual(trust, 0)
        self.assertEqual(signal.shape, (1090,))
        more = np.r_[controls, np.full(32, 800, dtype="f")]
        np.testing.assert_array_equal(a.control(more)[3], more)
        more[-1] = -1
        self.assertIsNone(a.control(more))
        for bad in (np.nan, -1.0, 3201.0):
            controls[-1] = bad
            self.assertIsNone(a.control(controls))

    def test_fill_softens_exposed_edges_only(self):
        plate = torch.ones(28, 38, 3)
        face = SimpleNamespace(plate=plate)
        rgb = torch.zeros_like(plate)
        z = torch.full((28, 38), 0.53)
        z[:, :11] = 0
        out = Shoulders._fill(face, rgb, z)
        torch.testing.assert_close(out[:, :7], plate[:, :7])
        torch.testing.assert_close(out[:, 16:], rgb[:, 16:])
        self.assertGreater(float(out[12, 11, 0]), 0.0)
        self.assertLess(float(out[12, 10, 0]), 1.0)

    def test_gnm_flow_replaces_motion_on_skin_only(self):
        motion = torch.ones(3, 2, 2)
        coords = torch.full_like(motion, 360)
        field = torch.tensor([2.0, -3.0, 0.5]).view(3, 1, 1)
        rigid = torch.full_like(motion, 9.0)
        self.assertTrue(
            torch.equal(
                follow_face(motion, rigid.clone(), coords, field * 0), motion + rigid
            )
        )
        result = follow_face(motion, rigid, coords, field)
        torch.testing.assert_close(result, motion + torch.tensor([4.0, -6.0]))
        coords[..., 1] = 698
        stable = torch.full_like(motion, 9.0)
        torch.testing.assert_close(
            follow_face(motion, stable, coords, field), motion + 9
        )
        coords[..., 1] = 618
        motion[..., 1] = -80
        torch.testing.assert_close(
            follow_face(motion, stable, coords, field), motion + 9
        )

    def test_cheek_calibration_requires_matching_splats(self):
        rig = SimpleNamespace(
            face=SimpleNamespace(attr=torch.zeros(2, 29)),
            model=SimpleNamespace(face_ids=torch.arange(2), bary=torch.ones(2, 3)),
        )
        with self.assertRaises(ValueError):
            Smile(
                {
                    "rest": torch.ones(2, 3),
                    "direction": torch.zeros(2, 3),
                    "shading": torch.zeros(2),
                    "binding": torch.zeros(32, dtype=torch.uint8),
                },
                rig,
            )

    def test_profile_solver_recovers_translation_and_expression(self):
        random = np.random.default_rng(128)
        mean = random.normal(0, 0.03, (478, 3)).astype("f")
        mean[:, 2] += 0.5
        basis = np.zeros((40, 478, 3), "f")
        basis[-1, :50, 1] = 0.06
        code = {"basis": basis, "mean": mean, "samples": np.empty(100)}
        rig = {
            "binding": torch.from_numpy(marker_binding(code)),
            "indices": torch.arange(478),
            "depth": torch.tensor([585.0]),
            "precision": torch.ones(478, 2),
            "bias": torch.zeros(51, 956),
        }
        k = np.float32([[1280, 0, 360], [0, 1280, 640], [0, 0, 1]])
        solver = Alignment(rig, code, k)
        face = mean + basis[-1] * 0.08 + np.float32([0.003, -0.002, 0])
        target = face @ k.T
        points = target[:, :2] / target[:, 2:]
        start = np.eye(3, 4, dtype="f")
        actual = start.copy()
        actual[:, 3] = [0.003, -0.002, 0]
        np.testing.assert_allclose(solver.project(face, actual), points, atol=1e-4)
        solver.bias[-1, 0] = 2.0
        offset = solver.project(face, actual)[0, 0] - points[0, 0]
        self.assertAlmostEqual(offset, 1.6, places=3)
        solver.bias[-1, 0] = 0.0
        rot, t, z = solver.solve(points, start, np.zeros(40, "f"))
        np.testing.assert_allclose(t, [0.003, -0.002, 0], atol=0.0002)
        self.assertAlmostEqual(z[-1], 0.08, delta=0.003)
        np.testing.assert_allclose(rot, np.eye(3), atol=0.002)
        start[2, 3] = -0.49
        self.assertIsNone(solver.solve(points, start, np.zeros(40, "f")))
        rig["binding"][0] ^= 1
        with self.assertRaises(ValueError):
            Alignment(rig, code, k)

    def test_geometry_track_preserves_uncalibrated_expression(self):
        random = np.random.default_rng(16)
        direct = GeometryAvatar.__new__(GeometryAvatar)
        direct.reference = random.normal(0, 0.02, (478, 3)).astype("f")
        direct.reference[:, 2] += 0.55
        direct.head = np.arange(20)
        direct.outside = 0
        direct.skull = SimpleNamespace(reset=lambda: None, locate=lambda v: (1.0, 0.0))
        direct.motion = lambda v: v
        target = direct.reference.copy()
        target[13, 1] += 0.01
        p = random.normal(360, 65, (478, 2)).astype("f")
        direct.alignment = SimpleNamespace(project=lambda v, h: p)
        direct.anchor = lambda pts, pose: (False, direct.reference, (2, 0.0, 0.0), 0.1)
        for error, value in [(0.1, 1.0), (2.125, 0.5), (6.0, 0.0)]:
            direct.turn = SimpleNamespace(track=lambda v, e=error: (v, (5, 0.2, e)))
            free, guided, trust, markers = direct.track(target)
            self.assertAlmostEqual(trust, value)
            self.assertEqual(guided is None, value == 0.0)
            if value == 1.0:
                self.assertIsNone(free)
            else:
                self.assertIs(free[3], target)
                self.assertIs(markers, p)
        self.assertEqual(direct.outside, 1)

    def test_skull_motion_is_independent_of_speech_and_respects_the_body(self):
        random = np.random.default_rng(116)
        rig = GeometryAvatar.__new__(GeometryAvatar)
        rig.reference = random.normal(0, 0.024, (500, 3)).astype("f")
        rig.reference[:, 2] += 0.55
        rig.matrix = np.float32([[1280, 0, 360], [0, 1280, 410], [0, 0, 1]])
        rig.head = np.arange(330, 410)
        rig.skin = np.arange(478)
        rig.body = np.arange(478, 500)
        rig.outside = 0
        pose = np.repeat(rig.reference[None], 8, 0)
        pose[:, :, 0] += np.arange(8)[:, None] * 0.002
        samples = np.arange(len(pose))
        rig.skull = MotionGuide(rig.motion(pose), samples, limit=1.63)
        uv = pose[:, :478] @ rig.matrix.T
        points = uv[:, :, :2] / uv[:, :, 2:]
        rig.turn = SimpleNamespace(
            track=lambda v: (v, (5, 0.2, 10.0)),
            pose=lambda z: (pose[round(z)], (round(z), 0.0, 0.0)),
            markers=points.reshape(8, 956),
        )
        rig.alignment = SimpleNamespace(
            indices=np.arange(478), project=lambda v, h: points[3].copy()
        )
        speaking = pose[3].copy()
        speaking[[14, 17, 152], 1] += 0.015
        free, guided, trust, p = rig.track(speaking)
        self.assertIsInstance(free, ExpressionPose)
        self.assertEqual((trust, rig.outside, guided[1][0]), (1.0, 0, 3))
        self.assertGreater(free.lips, 0.95)
        self.assertGreater(p[14, 1] - points[3, 14, 1], 25)
        speaking[rig.body, 0] += 0.04
        self.assertEqual(rig.skull.locate(rig.motion(speaking[None])[0])[1], 0)

    def test_invalid_expression_weights(self):
        with (
            patch("actor_gnm.load_weights", return_value={"samples": torch.ones(1)}),
            self.assertRaises(ValueError),
        ):
            expression_data(Path("."))


class TurnTest(unittest.TestCase):
    def test_fast_transition_split_and_invalid_indices(self):
        even = np.arange(0, 432, 2)
        for bad in (
            even[:-1],
            even.astype("f"),
            np.r_[even, 431],
            np.r_[even, 430],
            even[::-1],
        ):
            with self.assertRaises(ValueError):
                training_indices(bad)
        still = np.zeros((970, 720, 3), np.uint8)
        views = [still] * 216
        views[57] = still.copy()
        views[57][568:910, :106] = 120
        v = np.zeros((216, 7405, 3), np.float32)
        v[37, [7288, 7404, 1276, 1160], 1] = 0.004
        chosen = training_indices(transition_samples(views, v))
        np.testing.assert_array_equal(chosen[chosen % 2 == 1], [73, 75, 113, 115])
        self.assertIn(57, detail_centers(views))
        with self.assertRaises(ValueError):
            transition_samples(views[:-1], v)

    def test_do_not_deserialize_unknown_raft_weights(self):
        with self.assertRaisesRegex(ValueError, "Unexpected RAFT"):
            load_raft(Path(__file__))

    def test_free_turn_rejects_closed_eyes_and_tracks_direction(self):
        pts = np.zeros((11, 478, 2), np.float32)
        pts[:, 454, 0] = 100
        pts[:, 1, 0] = np.arange(11) * 10
        verts = np.ones((11, 19680, 3), np.float32)
        verts[:, [7288, 7404, 1276, 1160], 1] += 0.007
        verts[3] = 1
        ids = open_views(pts, verts)
        self.assertNotIn(3, ids)
        self.assertTrue((np.diff(yaw_signal(pts[ids])) > 0).all())
        np.testing.assert_allclose(yaw_signal(pts), yaw_signal(pts * 2 + 9))
        with self.assertRaises(ValueError):
            open_views(pts * 0, verts)
        self.assertAlmostEqual(follow_yaw(1, 0), 0.24)
        self.assertAlmostEqual(follow_yaw(-1, 0), -0.24)
        self.assertAlmostEqual(follow_yaw(0.2, 0.2), 0.2)

    def test_returning_pose_does_not_replace_an_outward_sample(self):
        angles = np.r_[0, 9, 18, 30, 45, 37, 26, 13, -9, -18, -30]
        with (
            patch("fit_turn.yaw_signal", return_value=np.deg2rad(angles)),
            patch("fit_turn.lid_gap", return_value=np.full(len(angles), 6.1)),
        ):
            ids = open_views(None, None)
        np.testing.assert_array_equal(ids, [10, 9, 8, 0, 1, 2, 3, 4])

    def test_shoulder_follow_is_bounded_and_settles_without_overshoot(self):
        shoulders = Shoulders.__new__(Shoulders)
        shoulders.state = None
        shoulders.rate = torch.tensor([[[0.4], [0.29]]])
        field = torch.zeros((2, 2, 1))
        shoulders.advance(field)
        torch.testing.assert_close(shoulders.delta, field)
        field[0] = -40
        history = []
        for _ in range(36):
            shoulders.advance(field)
            history.append(shoulders.delta[0, :, 0].numpy())
            self.assertEqual(torch.count_nonzero(shoulders.delta[1]), 0)
        np.testing.assert_allclose(history[0], [33.6, 36.636], atol=1e-4)
        self.assertTrue((np.diff(history, axis=0) < 0).all())
        self.assertLess(max(history[-1]), 0.01)

    def test_follow_moves_hair_without_dragging_the_face_or_leaving_the_frame(self):
        shoulders = Shoulders.__new__(Shoulders)
        shoulders.grid = torch.tensor([[[360.0, 70.0], [360.0, 360.0], [75.0, 790.0]]])
        shoulders.size = torch.tensor([360.0, 640.0])
        delta = torch.full((2, 80, 45), 90.0)
        motion = shoulders._warp(torch.zeros_like(shoulders.grid), delta)
        torch.testing.assert_close(motion[0, 1], torch.zeros(2))
        self.assertGreater(motion[0, 0, 1], 0)
        self.assertLessEqual(motion[0, 0, 1], 36)
        self.assertEqual(motion[0, 2, 0], 62)

    def test_only_accelerating_hair_trails_and_anchors_stay_fixed(self):
        flow = torch.full((2, 24, 24), 12.0)
        zero = torch.zeros_like(flow)
        lag = torch.full_like(flow[0], 0.35)
        for t in (0.0, 1.0):
            torch.testing.assert_close(strand_lag(flow, zero, lag, t), zero)
        for prior in (flow, 2 * flow):
            torch.testing.assert_close(strand_lag(flow, prior, lag, 0.5), zero)
        lag[:, :12] = 0
        delay = strand_lag(flow, zero, lag, 0.5)
        torch.testing.assert_close(delay[..., :12], zero[..., :12])
        self.assertTrue(torch.all((delay[..., 12:] > 0) & (delay[..., 12:] < 1)))

    def test_silhouette_controls_follow_each_shoulder(self):
        gray = np.full((1280, 720), 140, np.uint8)
        points = np.full((478, 2), 178, np.float32)
        blank = sparse_control(gray, points)
        gray[600:828, :50] = 15
        actual = sparse_control(gray, points)
        self.assertEqual(actual.shape, (1090,))
        np.testing.assert_array_equal(actual[:956], points.ravel())
        self.assertGreater((actual[956:1006] - blank[956:1006]).sum(), 0)
        np.testing.assert_array_equal(actual[1006:], blank[1006:])
        gray[848:1104, -80:] = 20
        extended = sparse_control(gray, points, sleeves=True)
        np.testing.assert_array_equal(extended[:1090], actual)
        np.testing.assert_array_equal(extended[1090:1106], np.zeros(16))
        np.testing.assert_array_equal(extended[1106:], np.full(16, 1600))

    def test_variable_anchor_spacing_does_not_accelerate_a_turn(self):
        samples = np.array([0, 1, 2, 4, 6, 8, 9, 10])
        markers = np.repeat((4 * samples)[:, None], 2, axis=1).astype("f")
        curve = PoseCurve(markers, samples)
        for k in range(1, 5):
            coef = local_weights(k, 0.5, curve.tangent[k])
            self.assertAlmostEqual(
                float(coef @ samples[:7]), samples[k : k + 2].mean(), places=5
            )
        for order in [range(11), range(10, -1, -1)]:
            guide = MotionGuide(markers, samples)
            for k in order:
                obs = np.array([k * 4, k * 4], "f")
                if k not in samples:
                    obs += [0.6, -0.6]
                phase, trust = guide.locate(obs)
                self.assertEqual(trust, 1)
                self.assertAlmostEqual(
                    phase, np.interp(k, samples, np.arange(len(samples))), places=4
                )
            self.assertEqual(guide.locate(markers[4]), (4, 1.0))

    def test_live_turn_holds_last_pose_on_dropout_or_unsupported_scene(self):
        rig = LiveControl.__new__(LiveControl)
        rig.n = 7
        rig.curve = PoseCurve(np.arange(7, dtype="f")[:, None])
        rig.path = np.arange(7, dtype=np.float32)[:, None, None] * np.ones(
            (7, 1, 3), np.float32
        )
        rig.position = 3.25
        rig.guide = MotionGuide(np.zeros((7, 1090), "f"), np.arange(7))
        rig.guide.speed = 0.5
        rig.bridged = rig.missing = rig.unsupported = 0
        rig.yaw = False
        rig.landmarks = lambda g: None
        gray = np.zeros((1280, 720), np.uint8)
        held, _ = rig.track(gray)
        self.assertEqual(rig.missing, 1)
        self.assertIsNone(rig.guide.speed)
        np.testing.assert_allclose(held, 3.25)
        rig.landmarks = lambda g: np.ones((478, 2), np.float32)
        rig.landmarks.lost = 0
        np.testing.assert_array_equal(rig.track(gray)[0], held)
        self.assertEqual(rig.unsupported, 1)
        with self.assertRaises(ValueError):
            rig.track(gray.T)

    def test_warmup_prefers_a_fast_blink_between_adjacent_poses(self):
        rig = TurnRig.__new__(TurnRig)
        rig.centers = np.array([0, 3, 4, 5, 6])
        rig.gaps = np.array([0, 7, 6, 2, 1])
        rig.shoulders = None
        rendered = []
        rig.pose = lambda z: z
        rig.render = rendered.append
        rig.warmup()
        self.assertEqual(rendered, [4.5])

    def test_control_is_reversible_and_independent_of_frame_number(self):
        x = np.arange(6, dtype=np.float32)
        ctrl = np.stack((x, 2 * x), 1)
        curve = PoseCurve(ctrl)
        for value in (1, 2.5, 2.5, 4.7, 0.7, 0, 5, 1):
            i, t, err = curve.locate(np.array([value, 2 * value]))
            self.assertAlmostEqual(i + t, value, places=5)
            self.assertLess(err, 1e-8)
        ctrl[1] = ctrl[0]
        self.assertTrue(np.isfinite(PoseCurve(ctrl).locate(ctrl[0])).all())

    def test_camera_and_rig_crop_at_both_image_edges(self):
        for p, expected in (([-1, -1, 1], [0, 0]), ([800, 1400, 1], [288, 768])):
            np.testing.assert_array_equal(
                face_corner(np.array([p]), [0], np.eye(3)), expected
            )

    def test_reject_invalid_geometry_before_projection(self):
        for invalid in (np.nan, 0, -0.5):
            pose = np.ones((19680, 3), np.float32)
            pose[-1, 2] = invalid
            with self.assertRaises(ValueError):
                TurnRig.__new__(TurnRig).track(pose)

    def test_blink_follows_lids_only_between_supported_poses(self):
        verts = np.ones((2, 19680, 3), np.float32)
        verts[:, [7288, 7404, 1276, 1160], 1] += np.array([[0.006], [0.002]])
        np.testing.assert_allclose(lid_gap(verts), [6, 2], atol=0.0001)
        t, w = blink_phase(0.2, 3.6, 6, 2, 0)
        rev, _ = blink_phase(0.8, 3.6, 2, 6, 0)
        self.assertAlmostEqual(t + rev, 1)
        self.assertGreater(t, 0.4)
        self.assertEqual(w, 1)
        for end in (-0.1, 0, 1, 1.2):
            self.assertEqual(blink_phase(end, 3.6, 6, 2, 0), (end, 0))
        self.assertEqual(blink_phase(0.4, 3, 5, 5, 0), (0.4, 0))
        self.assertEqual(blink_phase(0.4, 3, 5, 1, 4), (0.4, 0))
        self.assertLess(blink_phase(1e-6, 2, 6, 2, 0)[0], 1e-5)

    def test_blink_does_not_shift_hair_or_shoulders(self):
        centers = torch.tensor([[214.0, 270.0], [390.0, 285.0]])
        pixels = torch.tensor(
            [
                [[214.0, 270.0], [391.0, 286.0], [217.0, 304.0]],
                [[92.0, 270.0], [387.0, 384.0], [214.0, 700.0]],
            ]
        )
        mask = eye_mask(centers, pixels)
        torch.testing.assert_close(mask[0, :2], torch.ones(2))
        self.assertTrue(0 < mask[0, 2] < 1)
        torch.testing.assert_close(mask[1], torch.zeros(3))

    def test_every_blended_field_has_local_support(self):
        frames = np.random.default_rng(16).normal(size=(216, 3600)).astype("f")
        centers = field_centers(frames)
        self.assertEqual((centers[0], centers[-1]), (0, 215))
        self.assertLessEqual(np.diff(centers).max(), 4)
        for p in np.linspace(-0.35, 215.85, 1500):
            first, second, w = bracket(centers, p)
            self.assertTrue(0 <= w <= 0.5)
            j = np.clip(int(p), 0, 214)
            for idx in (first, second) if w else (first,):
                start = np.clip(centers[idx] - 3, 0, 209)
                coef = local_weights(j - start, p - j)
                self.assertAlmostEqual(float(coef.sum()), 1, places=5)
                self.assertAlmostEqual(coef @ np.arange(7), p - start, places=5)

    def test_blending_is_continuous_across_unequal_gaps(self):
        centers = np.array([0, 2, 6, 7, 9])

        def distance(p):
            a, b, u = bracket(centers, p)
            return (1 - u) * centers[a] + u * centers[b]

        for p in (1, 2, 4, 6, 6.5, 7, 8):
            self.assertLess(abs(distance(p + 1e-5) - distance(p - 1e-5)), 1e-4)


class LiveTest(unittest.TestCase):
    def test_profile_calibration_uses_matching_crop(self):
        image = np.zeros((1024, 819, 3), np.uint8)
        image[:, :, 0] = 90
        camera = np.array([[1024.0, 0, 409.5], [0, 1024.0, 512], [0, 0, 1]])
        target = np.array([[1280.0, 0, 360], [0, 1280.0, 640], [0, 0, 1]])
        v = np.array([[0.02, 0.04, 0.57]], np.float32)
        rgb, xyz = portrait_view(image, v, camera, target)
        self.assertEqual(rgb.shape, (1280, 720, 3))
        np.testing.assert_array_equal(rgb[640, 360], [0, 0, 90])
        np.testing.assert_allclose(xyz, v)
        with self.assertRaises(ValueError):
            portrait_view(image, v, np.eye(3), target)
        with self.assertRaises(ValueError):
            portrait_view(image, -v, camera, target)

    def test_expression_masks_follow_crop_and_lid_closure(self):
        points = np.full((478, 2), 190, np.float32)
        points[[33, 133, 159, 145]] = [[112, 160], [172, 160], [142, 150], [142, 170]]
        points[[362, 263, 386, 374]] = [[212, 160], [272, 160], [242, 160], [242, 161]]
        lip = [
            78,
            191,
            80,
            81,
            82,
            13,
            312,
            311,
            310,
            415,
            308,
            324,
            318,
            402,
            317,
            14,
            87,
            178,
            88,
            95,
        ]
        angle = np.linspace(-np.pi, np.pi, len(lip), endpoint=False)
        points[lip] = np.column_stack(
            (185 + 21 * np.cos(angle), 250 + 9 * np.sin(angle))
        )
        corner = np.array([43, 64])
        mouth, lid = face_zones(points, corner)
        self.assertEqual(lid[96, 99], 0)
        self.assertEqual(lid[96, 199], 255)
        self.assertEqual(mouth[186, 142], 1)
        self.assertEqual(mouth[175, 142], 0)
        self.assertEqual(mouth[96, 199], 0)
        self.assertFalse(face_zones(None, corner).any())

    @torch.inference_mode()
    def test_feature_projection_preserves_composited_rgb_and_bias(self):
        torch.manual_seed(7)
        net = StyleUNet()
        features = torch.randn(9, 32)
        color = torch.rand(9, 3)
        w = torch.rand(16, 9) / 12

        def composite(f):
            x = torch.cat((w @ color, w.sum(1, keepdim=True), w @ f), 1)
            return net.full_res(x.T.reshape(1, -1, 4, 4))

        expected = composite(features)
        torch.testing.assert_close(composite(compact_features(net, features)), expected)

    def test_inverse_camera_and_pose(self):
        xyz = np.array([[0.03, 0.01, 0.58], [-0.04, 0.02, 0.56], [0.0, 0.0, 0.61]], "f")
        k = np.array([[1280.0, 0.0, 360.0], [0.0, 1280.0, 640.0], [0.0, 0.0, 1.0]], "f")
        points = np.random.default_rng(42).normal(320, 80, (478, 2)).astype("f")
        data = fit_camera(np.stack([points, points]), np.stack([xyz, xyz]), k)
        data["k"] = k
        actual = predict(data, points + [8.0, 0.0])
        expected = xyz.copy()
        expected[:, 0] += 8 * xyz[:, 2] / 1280
        np.testing.assert_allclose(actual, expected, atol=1e-6)
        with self.assertRaises(ValueError):
            predict(data, np.zeros_like(points))

    def test_profile_reacquisition_reverses_crop_and_rejects_another_face(self):
        points = np.random.default_rng(451).normal([290, 430], 52, (478, 2)).astype("f")
        points[1, 0] = 220
        gray = np.zeros((720, 720), np.uint8)
        tracker = Landmarks.__new__(Landmarks)
        tracker.last = (gray, points)
        tracker.lost = tracker.recovered = 0
        center = points.mean(0)
        theta = np.deg2rad(18)
        c, s = np.cos(theta), np.sin(theta)
        rot = np.array([[c, s], [-s, c]], "f") * 1.55
        observed = (points + [6, 2] - center) @ rot + 360
        samples = iter([None, observed.astype("f"), None, (observed + 260).astype("f")])
        tracker.detect = lambda _: next(samples)
        with patch(
            "camera_rig.bridge_profile", side_effect=lambda *args: points.copy()
        ):
            p = tracker(gray)
            np.testing.assert_allclose(p, points + [2.7, 0.9], atol=1e-4)
            self.assertEqual((tracker.recovered, tracker.lost), (1, 0))
            np.testing.assert_array_equal(tracker(gray), points)
            self.assertEqual((tracker.recovered, tracker.lost), (1, 1))

    def test_tracker_bridges_profile_but_drops_stale_landmarks(self):
        rng = np.random.default_rng(451)
        a = rng.integers(0, 255, (720, 720), dtype=np.uint8)
        points = rng.uniform(100, 610, (478, 2)).astype("f")
        tracker = Landmarks.__new__(Landmarks)
        tracker.last = (a, points)
        tracker.lost = 17
        tracker.detect = lambda frame: None
        b = np.roll(a, 3, axis=1)
        p = tracker(b)
        np.testing.assert_allclose(np.median(p - points, axis=0), [3, 0], atol=0.2)
        self.assertIsNone(tracker(b))
        self.assertIsNone(tracker.last)
        tracker.detect = lambda frame: points
        np.testing.assert_array_equal(tracker(a), points)
        self.assertEqual(tracker.lost, 0)

    def test_background_stops_at_nose_outline(self):
        gray = torch.full((1280, 720), 138.0)
        gray[:, 144:149] = 97
        gray[:, 604:610] = 191
        mask = connected_background(gray)
        self.assertEqual(float(mask[350, 100]), 1.0)
        self.assertEqual(float(mask[350, 153]), 0.0)
        self.assertEqual(float(mask[350, 597]), 0.0)
        self.assertEqual(float(mask[350, 655]), 1.0)

    def test_switch_uses_observed_view_with_hysteresis(self):
        img = np.zeros((1280, 720), np.uint8)
        img[:400, 88:240] = 100
        x = descriptor(img)
        bank = np.stack([x + 0.10, x + 0.102, descriptor(np.fliplr(img))])
        self.assertEqual(select_view(bank, img, None), 0)
        self.assertEqual(select_view(bank, img, 1), 1)
        self.assertEqual(select_view(bank, np.fliplr(img), 0), 2)
        photos = np.array([True, False, True])
        self.assertEqual(select_view(bank, img, 0, photos), 1)
        self.assertEqual(select_view(bank, np.fliplr(img), 1, photos), 2)

    def test_graph_switch(self):
        if not torch.cuda.is_available():
            self.skipTest("CUDA required")
        first = torch.rand((720 * 1280, 3), device="cuda")
        second = Fitter(1 - first)
        fast = FastFit(first)
        flow = torch.zeros((160, 90, 2), device="cuda")
        fast(fast.func.a, flow)
        fast.select(second)
        motion, light = fast(second.a, flow)
        self.assertLess(float(motion.abs().max()), 0.01)
        self.assertLess(float(light.abs().max()), 0.001)

    def test_camera_drops_stale_frames_during_startup(self):
        class Fragments(io.BytesIO):
            def readinto(self, buf):
                return super().readinto(buf[:7213])

        raw = Fragments(b"".join(bytes([v]) * (720 * 1280) for v in range(5)))
        live = CameraFrames(raw)
        live.reader.join(3)
        self.assertFalse(live.reader.is_alive())
        output = io.BytesIO()
        report = pump(
            SimpleNamespace(track=lambda x: x, render=lambda x: x[:1, :2]),
            live,
            output,
        )
        self.assertEqual(report, {"frames": 1, "dropped": 4})
        self.assertEqual(output.getvalue(), b"\x04\x04")
        self.assertIsNone(live())
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            CameraFrames(io.BytesIO(b"short"))()

    def test_stream_truncation_and_order(self):
        with self.assertRaises(ValueError):
            read_raw(io.BytesIO(b"short"))
        self.assertIsNone(read_raw(io.BytesIO()))
        raw = io.BytesIO(bytes(720 * 1280) + b"x")
        self.assertEqual(read_raw(raw).shape, (1280, 720))
        self.assertEqual(raw.read(), b"x")

        class SlowPipe(io.BytesIO):
            def write(self, buf):
                return super().write(buf[:2])

        frames = iter([np.full((2, 2, 3), v, np.uint8) for v in range(3)] + [None])
        output = SlowPipe()
        report = pump(
            SimpleNamespace(track=lambda x: x, render=lambda x: x),
            lambda: next(frames),
            output,
        )
        self.assertEqual(report["frames"], 3)
        self.assertEqual(output.getvalue(), b"".join(bytes([v]) * 12 for v in range(3)))

    def test_microphone_pacing_waits_at_most_one_audio_packet(self):
        source = iter([b"a", b"b", b"c", None])
        output = io.BytesIO()
        with (
            patch("live_gnm.time.perf_counter", return_value=0.0),
            patch("live_gnm.time.sleep") as sleep,
        ):
            pump(
                SimpleNamespace(track=lambda x: x, render=lambda x: x),
                lambda: next(source),
                output,
                pace_audio=True,
            )
        self.assertEqual(output.getvalue(), b"abc")
        self.assertEqual([x.args[0] for x in sleep.call_args_list], [0.020] * 3)

    def test_metric_detects_a_shift(self):
        image = np.random.default_rng(42).integers(0, 255, (100, 100)).astype("f")
        np.testing.assert_allclose(ssim(image, image), 1, atol=1e-5)
        self.assertLess(ssim(image, np.roll(image, 1, 1)).mean(), 0.2)

    def test_metrics_use_untrained_frames_and_report_unobservable_eyes(self):
        counts = {
            name: sum(evaluation_frame(name, i) for i in range(n))
            for name, n in FRAMES.items()
        }
        self.assertEqual(
            counts, {"turns": 324, "speech": 212, "idle_expr": 236, "holdout": 408}
        )
        self.assertFalse(evaluation_frame("turns", 112))
        self.assertTrue(evaluation_frame("turns", 113))
        self.assertEqual(
            [i for i in range(432) if evaluation_frame("turns", i, 2)],
            list(range(1, 432, 2)),
        )
        results = summarize(
            {112: {"eye": {"ssim": None}}, 113: {"eye": {"ssim": 0.89, "lpips": 0.04}}},
            [],
        )
        self.assertEqual(results["eye"]["missing"], 1)
        self.assertEqual(results["eye"]["below_090"], 1)
        self.assertEqual(results["eye"]["worst_frame"], 113)

    def test_face_and_side_masks_do_not_overlap(self):
        fg = np.zeros((1280, 720), bool)
        fg[35:870, 90:640] = True
        parts = regions(fg, np.int32([[180, 210], [412, 312], [315, 555]]))
        self.assertFalse((parts["face"] & parts["sides"]).any())
        self.assertTrue(parts["silhouette"][35, 244])
        self.assertFalse(parts["crown"][0, 0])

    @unittest.skipUnless(torch.cuda.is_available(), "CUDA required")
    def test_neutral_shell_has_no_motion_or_relighting(self):
        color = torch.rand((720 * 1280, 3), device="cuda")
        fitter = Fitter(color)
        field, light = fitter(fitter.a, torch.zeros((160, 90, 2), device="cuda"))
        self.assertLess(float(field.abs().max()), 0.01)
        self.assertLess(float(light.abs().max()), 0.001)

    def test_head_shift_preserves_full_vertical_crown_translation(self):
        k = torch.tensor([[1000.0, 0.0, 360.0], [0.0, 1000.0, 640.0], [0.0, 0.0, 1.0]])
        rig = SimpleNamespace(k=k, inv=torch.linalg.inv(k).T)
        grid = torch.tensor([[[360.0, 100.0], [360.0, 350.0]]])
        depth = torch.full((1, 2), 0.5)
        change = torch.tensor([[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.02], [0.0, 0.0, 1.0, 0.0]])
        shift = head_shift(rig, grid, grid, depth, change)
        # 0.02 m at z=0.5 m projects to +40 px at both crown (y=100) and face (y=350).
        self.assertAlmostEqual(float(shift[0, 0, 1]), 40.0, delta=0.5)
        self.assertAlmostEqual(float(shift[0, 1, 1]), 40.0, delta=0.5)
