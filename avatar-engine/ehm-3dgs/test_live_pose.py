import json
import math
import unittest
from copy import deepcopy
from pathlib import Path

from live_pose import validate_pose, validate_sequence


def pose(timestamp=0):
    def arm():
        return {
            "upperArm": [0, 0, 0, 1],
            "forearm": [0, 0, 0, 1],
            "hand": {
                "wrist": [0, 0, 0, 1],
                **{
                    digit: [[0, 0, 0, 1] for _ in range(3)]
                    for digit in ("thumb", "index", "middle", "ring", "little")
                },
            },
        }

    return {
        "version": 1,
        "timestampUs": timestamp,
        "expression": {
            "jawOpen": 0.4,
            "mouthClose": 0,
            "mouthPucker": 0,
            "mouthFunnel": 0,
            "mouthSmileLeft": 1,
            "mouthSmileRight": 0.8,
            "browInnerUp": 0.3,
            "browDownLeft": 0,
            "browDownRight": 0,
        },
        "head": [0, 0.6, 0, 0.8],
        "gaze": {"yawDeg": -45, "pitchDeg": 35},
        "eyelids": {"left": 0, "right": 1},
        "torso": [0, 0, 0, -1],
        "arms": {"left": arm(), "right": arm()},
        "conversationState": "speaking",
    }


class LivePoseTests(unittest.TestCase):
    def test_complete_frame_and_independent_sequences(self):
        frame = pose()
        frame["arms"]["left"]["hand"]["index"][1] = [0, 0, 0, 0.9999999]
        original = deepcopy(frame)
        self.assertIsNone(validate_pose(frame))
        self.assertEqual(frame, original)
        for state in ("idle", "listening", "thinking", "speaking"):
            frame["conversationState"] = state
            self.assertIsNone(
                validate_sequence(iter([frame, pose(16667), pose(2**53 - 1)]))
            )

    def test_schema_objects_are_closed_and_all_fields_required(self):
        schema = json.loads(
            Path(__file__).with_name("live_pose.schema.json").read_text("utf-8")
        )

        def check(node):
            if node.get("type") == "object":
                self.assertIs(node["additionalProperties"], False)
                self.assertCountEqual(node["required"], node["properties"].keys())
            for value in node.values():
                if isinstance(value, dict):
                    check(value)

        check(schema)

    def test_invalid_fields(self):
        for path, invalid in {
            "version": [True, 2, "1"],
            "timestampUs": [-1, 0.5, 2**53, False, "0", math.inf, math.nan],
            "expression.jawOpen": [-0.01, 1.01, math.nan, True],
            "gaze.pitchDeg": [-36, 36, -math.inf],
            "gaze.yawDeg": [46, math.nan],
            "eyelids.right": [1.01, None],
            "head": [[0, 0, 0], [1, 1, 0, 0], [0, 0, 0, 1.0000001]],
            "torso": [[0, 0, 0, 0], [0, 0, 0, True], [0, 0, 0, 10**400]],
            "arms.left.upperArm": [[0, 0, 0, math.inf]],
            "arms.right.forearm": [[0, 0, 0, 0.99999]],
            "arms.left.hand.wrist": [[0, 0, math.nan, 1]],
            "arms.right.hand.thumb": [[], [[0, 0, 0, 1]] * 4],
            "conversationState": ["unknown", None],
        }.items():
            for value in invalid:
                with self.subTest(path=path, value=value):
                    frame = pose()
                    *parents, field = path.split(".")
                    target = frame
                    for key in parents:
                        target = target[key]
                    target[field] = value
                    with self.assertRaises(ValueError) as error:
                        validate_pose(frame)
                    self.assertIn(path, str(error.exception))

    def test_missing_and_unknown_fields(self):
        frame = pose()
        del frame["arms"]["left"]["hand"]["middle"]
        for invalid in (None, [], {}, frame, dict(pose(), rig="unknown")):
            with self.subTest(frame_type=type(invalid)), self.assertRaises(ValueError):
                validate_pose(invalid)

    def test_sequence_validates_last_joint_with_index(self):
        frame = pose(1)
        frame["arms"]["right"]["hand"]["little"][2] = [0, 0, 0, 0]
        with self.assertRaises(ValueError) as error:
            validate_sequence([pose(), frame])
        self.assertIn("$[1].arms.right.hand.little[2]", str(error.exception))

    def test_invalid_sequences(self):
        for frames in (None, [], [pose(1), pose(1)], [pose(0), pose(3), pose(2)]):
            with self.assertRaises(ValueError):
                validate_sequence(frames)
