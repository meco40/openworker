"""Offline CPU checks. No checkpoint, images or inference required."""

import unittest
from importlib.util import find_spec
from unittest.mock import Mock, patch

import fit_head
import numpy as np


def prediction(n=1):
    k = np.array([[800, 0, 320], [0, 810, 240], [0, 0, 1]], np.float32)
    return {
        "xy": np.tile(np.arange(729, dtype=np.float32)[:, None] / 2, (n, 1, 2)),
        "sigma": np.ones((n, 729, 1), np.float32),
        "identity": np.zeros((n, 253), np.float32),
        "expression": np.zeros((n, 383), np.float32),
        "rotations": np.zeros((n, 4, 3), np.float32),
        "translation": np.tile(np.array([0, 0, 1], np.float32), (n, 1)),
        "K": np.tile(k, (n, 1, 1)),
        "size": np.array([640, 480], np.int32),
    }


class FitHeadTest(unittest.TestCase):
    @unittest.skipUnless(find_spec("gnm"), "requires GNM metadata module")
    def test_google_metadata_preserves_glr_vertex_order(self):
        indices = list(range(729, 0, -1))
        task = {
            "landmarks": {
                "image_key": "color_image",
                "coordinates_key": "landmarks_pixel",
                "variances_key": "landmarks_variances",
                "landmark_indices": indices,
            }
        }
        metadata = {
            "roi_info": {},
            "signatures": [
                {"signature_name": "serving_default", "tasks": [task]},
            ],
        }
        np.testing.assert_array_equal(fit_head._glr_indices(metadata, 730), indices)
        with self.assertRaises(ValueError):
            fit_head._glr_indices(metadata, 729)
        indices.pop()
        with self.assertRaises(ValueError):
            fit_head._glr_indices(metadata, 730)

    def test_all_roles_one_joint_solve(self):
        roles = (
            "speech turns idle_expr front left45 right45 portrait_34 smile_teeth frown"
        )
        training = {}
        for i, role in enumerate(roles.split()):
            pred = prediction(119 if i < 3 else 1)
            pred["size"][0] += i
            pred["K"][:, 0, 0] += i
            pred["expression"][:, 0] = i
            pred["expression"][:, 1] = np.arange(len(pred["xy"]))
            training[role] = pred
        solved = np.ones(253, np.float32)
        with patch.object(fit_head, "_fit", return_value={"identity": solved}) as fit:
            result = fit_head.solve_identity(None, training)
            fit.assert_called_once()
            self.assertTrue(fit.call_args.kwargs["calibrate"])
            batch = fit.call_args.args[1]
            self.assertLessEqual(len(batch["xy"]), 100)
            tags = batch["expression"][:, 0]
            np.testing.assert_array_equal(np.unique(tags), np.arange(9))
            np.testing.assert_array_equal(batch["size"][:, 0], 640 + tags)
            np.testing.assert_array_equal(batch["K"][:, 0, 0], 800 + tags)
            for i in range(3):
                frames = batch["expression"][tags == i, 1]
                np.testing.assert_array_equal(frames[[0, -1]], [0, 118])
            np.testing.assert_array_equal(result, solved)

    def test_no_holdout_or_missing_role(self):
        training = dict.fromkeys(fit_head._ROLES, prediction())
        with self.assertRaises(ValueError):
            fit_head.solve_identity(None, {**training, "holdout": prediction()})
        del training["front"]
        with self.assertRaises(ValueError):
            fit_head.solve_identity(None, training)

    def test_photo_and_clip_use_only_fixed_identity(self):
        identity = np.arange(253, dtype=np.float32) / 253
        head = Mock(num_vertices=3, triangles=np.array([[0, 1, 2]]))
        head.side_effect = lambda **p: np.repeat(p["translation"][:, None], 3, axis=1)
        for n in (1, 2 * fit_head._WINDOW + 1):
            pred = prediction(n)
            pred["translation"][:, 0] = np.arange(n) / n
            fitted = {
                k: pred[k].copy() for k in ("expression", "rotations", "translation")
            }
            fitted["expression"][:, -2] = 1
            head.reset_mock()
            with patch.object(
                fit_head, "_fit", return_value=dict(fitted, identity=identity)
            ) as fit:
                out = fit_head.fit_sequence(head, pred, identity)
                fit.assert_called_once_with(head, pred, identity, calibrate=False)
            self.assertEqual(out.keys(), pred.keys() | {"vertices", "triangles"})
            self.assertEqual(out["triangles"].dtype, np.int32)
            self.assertEqual(out["vertices"].dtype, np.float32)
            self.assertEqual(out["vertices"].shape, (n, 3, 3))
            np.testing.assert_array_equal(out["vertices"][:, 0], pred["translation"])
            np.testing.assert_array_equal(out["identity"], identity)
            np.testing.assert_array_equal(pred["expression"], 0)
            for call in head.call_args_list:
                ids = call.kwargs["identity"]
                self.assertLessEqual(len(ids), fit_head._WINDOW)
                np.testing.assert_array_equal(ids, np.broadcast_to(identity, ids.shape))
                np.testing.assert_array_equal(call.kwargs["expression"][:, -2], 1)

    def test_reject_drift_and_nonpositive_depth(self):
        pred = prediction()
        identity = np.ones(253, np.float32)
        with (
            patch.object(
                fit_head, "_fit", return_value={**pred, "identity": identity + 1}
            ),
            self.assertRaises(RuntimeError),
        ):
            fit_head.fit_sequence(None, pred, identity)
        head = Mock(num_vertices=3, return_value=np.zeros((1, 3, 3), np.float32))
        with (
            patch.object(fit_head, "_fit", return_value={**pred, "identity": identity}),
            self.assertRaises(FloatingPointError),
        ):
            fit_head.fit_sequence(head, pred, identity)

    def test_invalid_inputs(self):
        pred = prediction()
        for key, bad in (
            ("xy", pred["xy"][:, :663]),
            ("sigma", -pred["sigma"]),
            ("expression", pred["expression"].astype(np.float64)),
            ("rotations", pred["rotations"] * np.nan),
            ("K", -pred["K"]),
            ("size", pred["size"].astype(np.float32)),
        ):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, key):
                fit_head.fit_sequence(None, {**pred, key: bad}, pred["identity"][0])
        with self.assertRaises(ValueError):
            fit_head.fit_sequence(None, pred, pred["identity"])
        with self.assertRaises(ValueError):
            fit_head.fit_sequence(None, prediction(0), pred["identity"][0])

    @unittest.skipUnless(
        find_spec("gnm") and find_spec("jax"), "requires google-gnm[predict]"
    )
    def test_google_camera_weights_and_stage_masks(self):
        import jax
        from gnm.prediction.fitter.losses import face_losses
        from gnm.prediction.fitter.scenarios import presets
        from gnm.shape import gnm_jax

        head = Mock(_glr_indices=np.arange(729, dtype=np.int32))
        head.vertex_group_mask.return_value = np.arange(729) == 3
        with (
            jax.default_device(jax.devices("cpu")[0]),
            patch.object(gnm_jax.GNM, "from_gnm"),
            patch.object(face_losses, "build_face_loss", return_value=()),
            patch.object(fit_head, "_optimize", autospec=True) as fit,
        ):
            fit.side_effect = lambda _, obs, params: params
            for calibrate, n in ((True, 9), (False, 1), (False, 129)):
                pred = prediction(n)
                pred["sigma"][:, 0] = 4
                pred["xy"][:, 2] = -1
                pred["K"][:, 0, 0] += np.arange(n)
                fit_head._fit(head, pred, pred["identity"][0], calibrate=calibrate)
                fitter, obs, params = fit.call_args.args
                (stage,) = fitter.stages
                self.assertEqual(params.gnm.identity.value.shape, (1, 1, 1, 253))
                self.assertEqual(params.gnm.identity.optimize, calibrate)
                self.assertEqual(stage.overrides["gnm.identity.optimize"], calibrate)
                self.assertEqual(params.gnm.rotations.value.shape, (1, n, 1, 4, 3))
                np.testing.assert_allclose(
                    params.camera.intrinsic_matrix[0, :, 0], pred["K"]
                )
                weights = np.asarray(obs.weights)[0, 0, 0]
                self.assertLess(weights[0], weights[1])
                self.assertEqual(weights[3] > weights[1], not calibrate)
                self.assertEqual(weights[2], 0)
                if calibrate or n == 1:
                    self.assertEqual(stage.disabled_terms, presets.TEMPORAL_TERM_NAMES)
                else:
                    self.assertFalse(stage.disabled_terms)
                    self.assertTrue(stage.sampler.freeze_overlap)
                    self.assertGreaterEqual(stage.sampler.overlap, 2)
                    sampler = stage.sampler.setup(n)
                    trainable = [
                        np.asarray(chunk)[np.asarray(mask).ravel()]
                        for chunk, mask in zip(sampler.chunks, sampler.trainable_masks)
                    ]
                    np.testing.assert_array_equal(
                        np.concatenate(trainable), np.arange(n)
                    )


if __name__ == "__main__":
    unittest.main()
