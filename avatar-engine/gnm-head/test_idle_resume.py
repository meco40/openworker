"""CPU check: a same-state idle request goes on at the requested frame, pose and yaw alike."""

import unittest
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from studio_preview import Preview
from turn_control import loop_turn

SPAN = (-32.4, 67.6)
LOOP = 96


class IdleResumeTest(unittest.TestCase):
    def setUp(self):
        # The rig's tensor() moves data to CUDA. These checks only count frames and yaw.
        patcher = patch("studio_preview.tensor", lambda x: x)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _preview(self):
        # Each rest pose stores its loop index in its first value, so the order is visible.
        poses = [
            (np.full((1, 3), i, "f"), np.eye(3, 4, dtype="f"), np.eye(3, 4, dtype="f"))
            for i in range(LOOP)
        ]
        preview = Preview.__new__(Preview)
        preview.idle = {state: poses for state in range(7)}
        preview.audio = None
        preview.root = None
        preview.rig = SimpleNamespace(
            turn_map=SimpleNamespace(span=SPAN),
            last=None,
            hair=None,
            performance=SimpleNamespace(driver=object(), previous=None),
        )
        return preview

    def test_same_state_restart_starts_at_the_requested_frame(self):
        frames = list(self._preview().poses(bytes([30, 0])))
        order = [int(pose[0][0, 0]) for pose, _ in frames]
        self.assertEqual(order, list(range(30, LOOP)) + list(range(30)))
        # The yaw follows the same loop frames, so the head does not step at the restart.
        yaw = np.array([angle for _, angle in frames])
        expected = loop_turn(0, SPAN)[np.arange(30, 30 + LOOP) % LOOP]
        self.assertLess(np.abs(yaw - expected).max(), 0.2)


if __name__ == "__main__":
    unittest.main()
