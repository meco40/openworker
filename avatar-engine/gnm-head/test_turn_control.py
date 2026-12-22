"""CPU checks for the Master turn: calibrated yaw map, bounded follower and turn schedules."""

import io
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from speech_motion import STEP
from studio_preview import LEAD, TAIL, Preview
from rig_motion import _poses
from turn_control import (
    AMAX,
    LOOP,
    MAX_TURN,
    RATE,
    SATURATE,
    VMAX,
    YawFollower,
    YawMap,
    compose,
    extend_head,
    follow,
    frame_rms,
    head_turn,
    loop_speed,
    loop_turn,
    neck_fade,
    reach,
    smoothstep,
    speech_turn,
    unturn,
)

# Reach measured on the StudioKopf turn calibration: left about -32, right about +68 deg.
SPAN = (-32.4, 67.6)
SAMPLES = np.arange(256)


def _sweep(frames):
    # Synthetic out-and-back sweeps: right to +40 deg, then left to -28 deg, both home by frame 240.
    right = 40 * np.sin(np.pi * np.clip(frames, 0, 120) / 120)
    left = -28 * np.sin(np.pi * np.clip(frames - 120, 0, 120) / 120)
    return right + left


YAW = _sweep(SAMPLES.astype(np.float64))


def _segment(seconds, amp):
    t = np.arange(int(seconds * 24000)) * 2 * np.pi * 220 / 24000
    return (np.sin(t) * amp).astype("<i2").tobytes()


class TurnMapTest(unittest.TestCase):
    def test_zero_is_the_centre_sample_and_the_map_is_monotone(self):
        ymap = YawMap(YAW, SAMPLES)
        lo, hi = ymap.span
        # The centre sample is the zero crossing between the strong peak (60) and the weak one (180).
        self.assertAlmostEqual(float(ymap.index(0.0)), 120.0, places=6)
        steps = np.diff(ymap.index(np.linspace(lo, hi, 400)))
        self.assertTrue((steps <= 1e-9).all() or (steps >= -1e-9).all())
        for theta in (-20.0, 15.0, 35.0):
            frame = ymap.frame(theta)
            self.assertLess(abs(np.interp(frame, SAMPLES, YAW) - theta), 1.5)

    def test_index_is_continuous_through_zero(self):
        # Two chains that both started at frame 0 put -0.1 deg about 4 samples away from zero.
        ymap = YawMap(YAW, SAMPLES)
        near = np.round(np.arange(-2.0, 2.0001, 0.1), 6)
        self.assertLess(np.abs(np.diff(ymap.index(near))).max(), 0.2)

    def test_deeper_weak_extreme_stays_on_the_same_chain(self):
        # Extended bank: the weak side goes on to -47 deg after the real sweep, then returns to centre.
        yaw = np.interp(SAMPLES, [0, 60, 120, 160, 190, 216, 255], [0, 45, 0, -29, -47, 0, 0])
        ymap = YawMap(yaw, SAMPLES)
        self.assertAlmostEqual(ymap.span[0], -47.0, places=6)
        self.assertAlmostEqual(ymap.span[1], 45.0, places=6)
        self.assertAlmostEqual(float(ymap.index(0.0)), 120.0, places=6)
        near = np.round(np.arange(-2.0, 2.0001, 0.1), 6)
        self.assertLess(np.abs(np.diff(ymap.index(near))).max(), 0.2)

    def test_rejects_a_centre_crossing_hidden_in_a_sampling_gap(self):
        frames = np.r_[np.arange(0, 101), np.arange(150, 217, 4)]
        yaw = np.interp(frames, [0, 60, 100, 150, 180, 216], [0, 45, 10, -20, -29, 0])
        with self.assertRaisesRegex(ValueError, "no centre crossing"):
            YawMap(yaw, frames)

    def test_rejects_a_map_that_misses_the_yaw_it_is_asked_for(self):
        # A 20 deg bump just before the centre is skipped by the chain: the yaw in between is not reached.
        yaw = np.interp(SAMPLES, [0, 60, 114, 118, 120, 180, 255], [0, 40, 2, 20, 0, -28, 0])
        with self.assertRaisesRegex(ValueError, "misses the yaw"):
            YawMap(yaw, SAMPLES)

    def test_map_settles_past_the_calibrated_reach_by_at_most_saturate(self):
        ymap = YawMap(YAW, SAMPLES)
        lo, hi = ymap.span
        for edge, far in ((lo, -90.0), (hi, 90.0)):
            at_edge = float(ymap.index(edge))
            beyond = float(ymap.index(far))
            # Outward the index moves on, but only by SATURATE units: it never jumps and never runs away.
            self.assertGreater(abs(beyond - at_edge), 0.0)
            self.assertLessEqual(abs(beyond - at_edge), SATURATE + 1e-9)

    def test_map_rejects_a_sweep_without_both_sides_and_unordered_frames(self):
        with self.assertRaisesRegex(ValueError, "no outward sweep"):
            YawMap(np.abs(YAW), SAMPLES)
        with self.assertRaisesRegex(ValueError, "Invalid turn yaw"):
            YawMap(YAW, SAMPLES[::-1])


def _rendered(ymap, theta, centre):
    # Rendered yaw = calibrated yaw at the (possibly settled) pose index + the extra rigid turn.
    return np.interp(ymap.index(theta), SAMPLES, YAW) - centre + ymap.extra(theta)


class ExtensionTest(unittest.TestCase):
    def test_extra_is_zero_inside_the_sweep_and_turns_on_past_both_edges(self):
        ymap = YawMap(YAW, SAMPLES)
        lo, hi = ymap.span
        for theta in (0.0, lo + 1.0, hi):
            self.assertEqual(ymap.extra(theta), 0.0)
        # Rendered yaw follows the overshoot, short by at most (1 - slope) * BLEND / 2 (the blend).
        centre = np.interp(ymap.index(0.0), SAMPLES, YAW)
        self.assertAlmostEqual(_rendered(ymap, lo - 10.0, centre), lo - 10.0, delta=0.9)
        self.assertAlmostEqual(_rendered(ymap, hi + 5.0, centre), hi + 5.0, delta=0.9)
        self.assertLess(ymap.extra(lo - 0.5), 0.0)

    def test_index_settles_c1_past_the_edge(self):
        # The pose index keeps its in-sweep rate across the edge and then saturates; it never jumps.
        ymap = YawMap(YAW, SAMPLES)
        lo, _ = ymap.span
        # The settle curve bends over S / rate degrees; a step of 1e-4 deg stays in its linear part.
        step = 1e-4
        inside = (float(ymap.index(lo + step)) - float(ymap.index(lo))) / step
        outside = (float(ymap.index(lo)) - float(ymap.index(lo - step))) / step
        self.assertAlmostEqual(outside, inside, delta=0.005 * abs(inside))

        ramp = lo - np.linspace(0.0, 12.0, 1201)  # degrees past the edge, 0.01 deg apart
        speed = np.diff(ymap.index(ramp))
        self.assertLess(np.abs(np.diff(speed)).max(), 0.5 * np.abs(speed).max())

    def test_index_speed_is_continuous_for_a_frame_rate_ramp_across_the_edge(self):
        # A 24 fps ramp out to 8 deg past the edge (smoothstep, peak 50 deg/s): the index speed is continuous,
        # so no single frame moves the calibrated pose by a jump larger than the neighbouring frames.
        ymap = YawMap(YAW, SAMPLES)
        lo, _ = ymap.span
        n = 24 * 2  # a 2 s ramp of 8 deg: peak 1.5 * 8 / 2 = 6 deg/s
        target = lo - 8.0
        frames = np.arange(n + 1)
        requested = lo + (target - lo) * smoothstep(frames / n)
        index = ymap.index(requested)
        steps = np.diff(index)
        second = np.diff(steps)
        self.assertLess(np.abs(second).max(), 0.5 * np.abs(steps).max())

    def test_rendered_speed_is_continuous_across_the_edge_for_a_ramp(self):
        ymap = YawMap(YAW, SAMPLES)
        lo, _ = ymap.span
        centre = np.interp(ymap.index(0.0), SAMPLES, YAW)
        n = 24 * 2
        frames = np.arange(n + 1)
        requested = lo + (lo - 8.0 - lo) * smoothstep(frames / n)
        rendered = np.array([_rendered(ymap, theta, centre) for theta in requested])
        speed = np.diff(rendered)
        # The rendered speed may differ from the requested one, but it must not step at the junction.
        self.assertLess(np.abs(np.diff(speed)).max(), 0.5 * np.abs(speed).max())

    def test_unturn_undoes_the_head_turn_about_its_pivot(self):
        pivot = np.array([0.0, -0.04, 0.57])
        turn = head_turn(-30.0, pivot)
        back = compose(unturn(turn), turn)
        self.assertTrue(np.allclose(back, np.eye(3, 4), atol=1e-5))

    def test_rendered_yaw_is_c1_at_the_edge(self):
        # Rendered yaw = calibrated yaw at the clamped pose + extra turn. Below the edge the pose is
        # held (slope 0) and the blended turn starts at the calibrated slope; the two one-sided slopes agree.
        ymap = YawMap(YAW, SAMPLES)
        lo, _ = ymap.span
        centre = np.interp(ymap.index(0.0), SAMPLES, YAW)

        def rendered(theta):
            return np.interp(ymap.index(theta), SAMPLES, YAW) - centre + ymap.extra(theta)

        # Secants over 1 deg: sub-degree steps are quantised by whole frames near a flat extreme.
        below = rendered(lo) - rendered(lo - 1.0)
        above = rendered(lo + 1.0) - rendered(lo)
        self.assertAlmostEqual(below, above, delta=0.05)
        self.assertAlmostEqual(above, ymap.slopes[0], delta=0.05)

    def test_reach_is_unchanged_by_default_and_extends_the_weak_side_when_asked(self):
        span = (-28.7, 63.4)
        self.assertEqual(reach(span, -1.0), min(MAX_TURN, 0.9 * 28.7))
        with patch("turn_control.EXTEND_LIMIT", 12.0):
            self.assertAlmostEqual(reach(span, -1.0, extend=True), 28.7 + 12.0)
            self.assertEqual(reach(span, 1.0, extend=True), MAX_TURN)
        with patch("turn_control.EXTEND_LIMIT", 0.0):
            self.assertEqual(reach(span, -1.0, extend=True), 28.7)
        # Accepted on StudioKopf45-candidate (sweep 28.725): the weak reach is the verified 45 deg, never more.
        self.assertEqual(reach((-28.725, 63.364), -1.0, extend=True), MAX_TURN)
        self.assertEqual(reach((-28.725, 63.364), -1.0), min(MAX_TURN, 0.9 * 28.725))
        self.assertEqual(reach((-200.0, 300.0), -1.0, extend=True), MAX_TURN)

    def test_head_turn_is_rigid_about_the_pivot_and_reads_back_as_its_yaw(self):
        pivot = np.array([0.0, -0.04, 0.57])
        turn = head_turn(-40.0, pivot)
        rot = turn[:, :3].astype(np.float64)
        self.assertTrue(np.allclose(rot @ rot.T, np.eye(3), atol=1e-6))
        self.assertTrue(np.allclose(rot @ pivot + turn[:, 3], pivot, atol=1e-6))
        self.assertAlmostEqual(np.degrees(np.arctan2(rot[0, 2], rot[2, 2])), -40.0, places=4)

    def test_neck_fade_keeps_the_skull_and_releases_the_neck(self):
        bottom = 0.0227
        weight = neck_fade(np.array([-0.2, -0.05, bottom - 0.035, bottom]), bottom)
        self.assertTrue(np.allclose(weight, [1.0, 1.0, 1.0, 0.0], atol=1e-6))

    def test_turned_head_fit_is_the_turn_composed_with_the_calibrated_fit(self):
        # The head transform fitted from the moved vertices must equal turn ∘ fit(calibrated),
        # otherwise the rendered skull and the rest of the head drift apart.
        rng = np.random.default_rng(0)
        base = rng.normal(size=(60, 3)) * 0.05 + np.array([0.0, -0.1, 0.55])
        verts = base + 0.002 * rng.normal(size=base.shape)
        ids = np.arange(20)
        turn = head_turn(-20.0, np.array([0.0, -0.04, 0.57]))
        moved = extend_head(verts, turn, np.ones(len(base)))
        fit = _poses(np.stack([base, verts]), ids)[1]
        fit_moved = _poses(np.stack([base, moved]), ids)[1]
        self.assertTrue(np.allclose(fit_moved, compose(turn, fit), atol=1e-5))

    def test_extended_turn_leaves_rows_outside_the_weight_untouched(self):
        rng = np.random.default_rng(1)
        verts = rng.normal(size=(60, 3)) * 0.05 + np.array([0.0, -0.1, 0.55])
        turn = head_turn(-30.0, np.array([0.0, -0.04, 0.57]))
        moved = extend_head(verts, turn, np.r_[np.ones(40), np.zeros(20)])
        self.assertTrue(np.array_equal(moved[40:], verts[40:]))
        self.assertFalse(np.allclose(moved[:40], verts[:40]))


class FollowerTest(unittest.TestCase):
    def test_speed_and_acceleration_stay_bounded_and_never_jump(self):
        target = 40 * np.sin(np.linspace(0, 8 * np.pi, 600))
        out = follow(-45.0, VMAX, target)
        speeds = np.diff(np.r_[-45.0, out]) * RATE
        jumps = np.diff(np.r_[VMAX, speeds])
        self.assertLessEqual(np.abs(speeds).max(), VMAX + 1e-6)
        self.assertLessEqual(np.abs(jumps).max(), AMAX / RATE + 1e-6)
        self.assertLessEqual(np.abs(jumps * RATE).max(), AMAX + 1e-6)

    def test_calibrated_schedule_is_followed_without_lag(self):
        schedule = np.tile(loop_turn(1, SPAN), 3)
        out = follow(schedule[0], 0.0, schedule)
        self.assertLess(np.abs(out - schedule).max(), 0.05)

    def test_large_error_settles_without_overshoot(self):
        out = follow(30.0, 0.0, np.zeros(int(3 * RATE)))
        self.assertLess(abs(out[-1]), 0.05)
        self.assertTrue((np.diff(out) <= 1e-9).all())
        self.assertLess(np.abs(np.diff(np.r_[30.0, out]) * RATE).max(), VMAX)

    def test_per_frame_cost_stays_inside_the_frame_budget(self):
        ymap = YawMap(YAW, SAMPLES)
        follower = YawFollower(0.0)
        start = time.perf_counter()
        for i in range(2000):
            value = float(i % 60) - 30
            ymap.index(value)
            follower.step(value, 0.0, 0.0)
        self.assertLess((time.perf_counter() - start) / 2000, 1e-3)


class ScheduleTest(unittest.TestCase):
    def test_loops_are_periodic_frontal_at_the_seam_and_within_reach(self):
        for state in range(7):
            yaw = loop_turn(state, SPAN)
            self.assertEqual(len(yaw), LOOP)
            self.assertLess(abs(yaw[0]), 1e-9)
            self.assertLess(abs(yaw[-1]), 0.5)
            self.assertLessEqual(np.abs(loop_speed(yaw)).max(), 60.0 + 1e-6)
            self.assertLessEqual(np.abs(yaw).max(), 45.0)
        self.assertTrue(20 <= np.abs(loop_turn(1, SPAN)).max() <= 45)

    def test_speech_turns_are_occasional_frontal_at_both_ends_and_within_reach(self):
        pcm = b"".join(
            [
                _segment(2.5, 9000),
                _segment(0.8, 0),
                _segment(2.5, 9000),
                _segment(0.8, 0),
                _segment(2.5, 9000),
                _segment(1.2, 0),
                _segment(2.0, 9000),
            ]
        )
        turn = speech_turn(pcm, SPAN)
        self.assertEqual(len(turn), -(-len(pcm) // (2 * STEP)))
        self.assertTrue(np.all(turn[: int(RATE)] == 0))
        self.assertTrue(np.all(turn[-12:] == 0))
        self.assertGreater(np.abs(turn).max(), 15.0)
        self.assertLessEqual(turn.max(), 45.0 + 1e-9)
        self.assertGreaterEqual(turn.min(), 0.9 * SPAN[0] - 1e-9)
        self.assertLessEqual(np.abs(np.gradient(turn) * RATE).max(), 60.0 + 1e-6)
        np.testing.assert_array_equal(turn, speech_turn(pcm, SPAN))
        self.assertFalse(np.any(speech_turn(pcm[:4000], SPAN)))

    def test_partial_frames_are_counted_like_the_frame_readers(self):
        self.assertEqual(len(frame_rms(bytes(2 * (2 * STEP + 1)))), 3)

    def test_every_resting_state_continues_from_any_displayed_frame(self):
        for state in range(7):
            angles = loop_turn(state, SPAN)
            speeds = loop_speed(angles)
            for target in range(7):
                schedule = loop_turn(target, SPAN)
                if target != state:
                    schedule = np.r_[np.zeros(LEAD), schedule]
                for index in range(0, LOOP, 11):
                    yaw0, speed0 = angles[index], speeds[index]
                    out = follow(yaw0, speed0, schedule)
                    first_speed = (out[0] - yaw0) * RATE
                    self.assertLessEqual(abs(first_speed - speed0), AMAX / RATE + 1e-6)
                    steps = np.abs(np.diff(np.r_[yaw0, out])) * RATE
                    self.assertLessEqual(steps.max(), VMAX + 1e-6)


class PreviewTurnTest(unittest.TestCase):
    def setUp(self):
        # The rig's tensor() moves data to CUDA. These checks only count frames and yaw.
        patcher = patch("studio_preview.tensor", lambda x: x)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _preview(self):
        preview = Preview.__new__(Preview)
        pose = (np.zeros((1, 3), "f"), np.eye(3, 4, dtype="f"), np.eye(3, 4, dtype="f"))
        preview.idle = {state: [pose] * LOOP for state in range(7)}
        preview.audio = None
        preview.root = None
        preview.rig = SimpleNamespace(
            turn_map=SimpleNamespace(span=SPAN),
            last=None,
            hair=None,
            performance=SimpleNamespace(
                driver=object(),
                previous=None,
                plan=lambda source, marked, target: ((pose, pcm) for _, pcm in source),
            ),
        )
        return preview

    def test_idle_request_yields_one_yaw_per_frame_seeded_from_the_displayed_frame(self):
        preview = self._preview()
        # Rest index 5, state 0 switching to thinking (code 3): lead-in plus one loop.
        frames = list(preview.poses(bytes([5, 3])))
        self.assertEqual(len(frames), LEAD + LOOP)
        yaws = np.array([yaw for _, yaw in frames])
        origin = loop_turn(0, SPAN)[5]
        self.assertLessEqual(abs(yaws[0] - origin), VMAX / RATE)

    def test_speech_request_yields_lead_utterance_and_tail(self):
        preview = self._preview()
        pcm = bytes(2 * 5 * STEP + 300)  # five full frames and one partial frame
        frames = list(preview.poses(bytes([0, 21]) + bytes(4) + pcm))
        self.assertEqual(len(frames), LEAD + 6 + TAIL)

    def test_serve_hands_each_frame_its_yaw(self):
        preview = Preview.__new__(Preview)
        seen = []
        preview.rig = SimpleNamespace(
            performance=SimpleNamespace(driver=None),
            track=lambda frame, turn=None: seen.append(turn),
            render=lambda tracked: np.zeros((4, 4, 3), np.uint8),
        )
        preview.poses = lambda request: iter([((i,), 0.5 * i) for i in range(4)])
        out = io.BytesIO()
        preview.serve(io.BytesIO((2).to_bytes(4, "little") + bytes(2)), out)
        self.assertEqual(seen, [0.0, 0.5, 1.0, 1.5])
        self.assertGreater(len(out.getvalue()), 0)


class TurnedHairTest(unittest.TestCase):
    """Hair lattice under the rigid extension: skull-attached cells follow it, backdrop and shoulders do not."""

    def test_only_skull_cells_with_turn_weight_one_take_the_extension(self):
        import torch

        from strand_gnm import HairCloud

        hair = HairCloud.__new__(HairCloud)
        hair.free = False
        torch.manual_seed(0)
        hair.points = torch.cat((torch.rand(2, 3, 3) + 1.0, torch.ones(2, 3, 1)), -1)
        calibrated = torch.tensor(np.eye(3, 4), dtype=torch.float32)
        calibrated[:, 3] = torch.tensor([0.01, -0.02, 0.03])
        turned = torch.tensor(head_turn(-20.0, np.array([0.0, -0.04, 0.57])), dtype=torch.float32)
        body = torch.tensor(np.eye(3, 4), dtype=torch.float32)
        skull_then = hair.points @ calibrated.T
        skull_turn = hair.points @ turned.T
        ones = torch.ones(2, 3, 1)
        zeros = torch.zeros(2, 3, 1)
        # Skull cell, extension on the backdrop: the calibrated pose.
        out = hair.deform(calibrated, body, ones, turned, zeros)
        self.assertTrue(torch.allclose(out, skull_then, atol=1e-5))
        # Skull cell, skull-attached: the full extension.
        out = hair.deform(calibrated, body, ones, turned, ones)
        self.assertTrue(torch.allclose(out, skull_turn, atol=1e-5))
        # Shoulder cell: calibrated body pose, whatever the turn weight.
        out = hair.deform(calibrated, body, zeros, turned, ones)
        self.assertTrue(torch.allclose(out, hair.points @ body.T, atol=1e-5))
        # No extension: the head is used as given, as before.
        out = hair.deform(turned, body, ones)
        self.assertTrue(torch.allclose(out, skull_turn, atol=1e-5))


class CarriedHeadTest(unittest.TestCase):
    """The recorded skull offset must move the skull and the face alike, or the face renders twice."""

    def test_skull_follows_the_face_and_a_rig_without_hair_drops_the_offset(self):
        from voice_gnm import Speaker

        rig = Speaker.__new__(Speaker)
        rng = np.random.default_rng(0)
        rig.reference = rng.uniform(-0.1, 0.1, (60, 3)).astype(np.float32) + [0, 0, 0.6]
        rig.head = np.arange(40)
        rig.skull_weight = np.r_[np.ones(40), np.zeros(10)]
        rig.hair, rig.turn_weight = object(), object()
        turn = head_turn(-20.0, np.array([0.0, 0.0, 0.6]))
        skull = head_turn(8.0, np.array([0.02, 0.0, 0.5]))
        vertices = rig.reference @ turn[:, :3].T + turn[:, 3]
        (moved, pose), head = rig.carry_head((vertices, (1, 0.5, 0.0)), skull)
        np.testing.assert_allclose(moved[:40], rig.reference[:40] @ head[:, :3].T + head[:, 3], atol=1e-5)
        np.testing.assert_allclose(moved[50:], vertices[50:])
        np.testing.assert_allclose(compose(pose[3], turn), head, atol=1e-5)
        rig.hair = None
        (kept, pose), head = rig.carry_head((vertices, (1, 0.5, 0.0)), skull)
        np.testing.assert_allclose(kept, vertices)
        self.assertEqual(len(pose), 3)
        np.testing.assert_allclose(head, turn, atol=1e-5)


if __name__ == "__main__":
    unittest.main()
