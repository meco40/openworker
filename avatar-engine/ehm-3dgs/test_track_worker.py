import hashlib
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import track_worker
from capture import CHEST_UP, LEARNING


class TrackWorkerTest(unittest.TestCase):
    def test_tracker_hash_accepts_only_the_verified_pair_or_neither(self):
        assets = {k: (1, hashlib.sha256(k.encode()).hexdigest()) for k in ("a", "b")}
        with (
            TemporaryDirectory() as tmp,
            patch.object(track_worker, "TRAINING_ASSETS", assets),
        ):
            root = Path(tmp)
            hub = root / "hub/checkpoints"
            hub.mkdir(parents=True)
            (hub / "tracker").write_bytes(b"model")
            legacy = track_worker.tree_digest(root)
            (hub / "a").write_bytes(b"a")
            with self.assertRaisesRegex(ValueError, "Incomplete"):
                track_worker.tree_digest(root)
            (hub / "b").write_bytes(b"b")
            self.assertEqual(track_worker.tree_digest(root), legacy)
            (hub / "other").write_bytes(b"a")
            self.assertNotEqual(track_worker.tree_digest(root), legacy)
            (hub / "a").write_bytes(b"x")
            with self.assertRaisesRegex(ValueError, "Invalid"):
                track_worker.tree_digest(root)

    def test_with_hands_requires_legacy_roles_before_model_check(self):
        with (
            patch("builtins.print"),
            patch.object(track_worker, "OUTPUT") as output,
            patch.object(track_worker, "check_sources") as check,
            patch.object(
                track_worker, "tree_digest", return_value=track_worker.TREE
            ) as tree,
            patch.object(track_worker, "TemporaryDirectory"),
            patch.object(track_worker, "_launch") as launch,
        ):
            output.iterdir.return_value = []
            check.return_value = {"clips": dict.fromkeys((*CHEST_UP, "holdout"))}
            with (
                patch("sys.argv", ["worker", "track", "--with-hands"]),
                self.assertRaisesRegex(ValueError, "with_hands"),
            ):
                track_worker.main()
            tree.assert_not_called()
            launch.assert_not_called()
            for roles, args in (
                (CHEST_UP, []),
                (LEARNING, []),
                (LEARNING, ["--with-hands"]),
            ):
                check.return_value = {"clips": dict.fromkeys((*roles, "holdout"))}
                with patch("sys.argv", ["worker", "track", *args]):
                    track_worker.main()
                self.assertEqual(
                    [call.args[0] for call in launch.call_args_list],
                    [track_worker._track, track_worker._export],
                )
                launch.reset_mock()
