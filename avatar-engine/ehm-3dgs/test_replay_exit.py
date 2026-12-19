import io
import json
import sys
import unittest
from unittest.mock import Mock, patch

import worker


class ReplayExitTests(unittest.TestCase):
    def test_replay_preserves_json_and_fails_only_on_mismatch(self):
        for matches, expected_exit in ((False, 2), (True, 0), (None, 0)):
            result = {
                "matchesOriginal": matches,
                "frames": 486,
                "rawRgbSha256": "a" * 64,
            }
            replay = Mock(return_value=result.copy())
            with (
                self.subTest(matches=matches),
                patch.dict(sys.modules, playback=Mock(replay=replay)),
                patch("sys.argv", ["worker.py", "replay", "--persona", "test"]),
                patch("sys.stdout", new_callable=io.StringIO) as stdout,
            ):
                code = worker.main()
                replay.assert_called_once_with(worker.RUN, worker.TRACKS, "test")
                self.assertEqual(json.loads(stdout.getvalue()), result)
                self.assertEqual(code, expected_exit)
