import unittest

import numpy as np
from hair_shell import _VIEWS, hair_shell
from seed_splats import _depth, _skin_samples, seed_splats
from test_hair_shell import fixture


def mesh():
    # Two skin patches with a 4:1 area ratio, small anatomy and a cropped torso.
    patches = [
        (2, 2, 24),
        (30, 2, 12),
        (47, 2, 6),
        (55, 2, 1),
        (58, 2, 3),
        (2, 30, 5),
        (10, 30, 5),
        (18, 30, 4),
        (26, 30, 6),
        (40, 30, 40),
        (2, 2, 20),
        (100, 0, 1000),
    ]
    labels = np.array([0, 0, 1, 1, 2, 3, 4, 5, 6, 8, 8, 8], np.uint8)
    verts = []
    for i, (x, y, d) in enumerate(patches):
        z = 1.2 if i == 10 else 1.0
        verts.extend(
            [
                (x * z / 500, y * z / 500, z),
                ((x + d) * z / 500, y * z / 500, z),
                (x * z / 500, (y + d) * z / 500, z),
            ]
        )
    faces = np.arange(len(verts), dtype=np.int32).reshape(-1, 3)
    photos = {}
    for name in _VIEWS:
        rgb = np.full((48, 64, 3), (70, 90, 110), np.uint8)
        rgb[30:, :16] = 255
        if name == "front":
            rgb[:] = 0
        photos[name] = {
            "vertices": np.array(verts, np.float32),
            "rgb": rgb,
            "alpha": np.full(rgb.shape[:2], 255, np.uint8),
            "K": np.diag([500, 500, 1]).astype(np.float32),
        }
    return photos, faces, labels


class SeedTest(unittest.TestCase):
    def test_occluded_skin_keeps_observed_color(self):
        samples = np.array(
            [
                [[22, 18, 19], [40, 35, 29]],
                [[21, 17, 15], [21, 17, 15]],
                [[190, 149, 123], [15, 11, 12]],
            ],
            np.float32,
        )
        _skin_samples(samples)
        np.testing.assert_array_equal(
            np.nanmedian(samples, axis=0), [[190, 149, 123], [21, 17, 15]]
        )

    def test_area_detail_and_color(self):
        photos, faces, labels = mesh()
        out = seed_splats(photos, faces, labels, 4000, 0)
        rev = seed_splats(dict(reversed(photos.items())), faces, labels, 4000, 0)
        for key in out:
            np.testing.assert_array_equal(out[key], rev[key])
        ids = out["face_ids"]
        counts = np.bincount(ids, minlength=len(faces))
        self.assertTrue((counts[:10] > 10).all())
        self.assertAlmostEqual(counts[0] / counts[1], 4, delta=0.6)
        self.assertFalse(counts[10:].any())
        self.assertFalse(out["hair"].any())
        teeth = np.isin(labels[ids], [3, 4])
        self.assertLess(out["rgb"][teeth].max(), 0.86)
        np.testing.assert_allclose(
            out["rgb"][~teeth] * 255, np.tile([70, 90, 110], ((~teeth).sum(), 1))
        )

    def test_occlusion_and_hidden_anatomy(self):
        photos, faces, labels = mesh()
        for name, photo in photos.items():
            v = photo["vertices"]
            # Only the smile exposes the upper teeth. Tongue stays behind skin.
            v[faces[7]] = v[faces[0]] * 1.1
            if name != "smile_teeth":
                v[faces[5]] = v[faces[0]] * 1.1
            else:
                photo["rgb"][30:, :8] = [155, 140, 125]
            photo["alpha"][:26, 30:42] = 0
        out = seed_splats(photos, faces, labels, 1200, 0)
        ids = out["face_ids"]
        self.assertNotIn(1, ids)
        self.assertIn(7, ids)
        self.assertIn(5, ids)
        np.testing.assert_allclose(
            out["rgb"][ids == 5].mean(0) * 255, [155, 140, 125], atol=0.001
        )

    def test_depth(self):
        photo = {
            "vertices": np.array([[0, 0, 1], [8, 0, 2], [0, 8, 2]], np.float32),
            "K": np.eye(3, dtype=np.float32),
            "alpha": np.ones((4, 4), np.uint8),
        }
        z = _depth(photo, np.array([[0, 2, 1]], np.int32))
        self.assertAlmostEqual(z[1, 1], 1 / 0.625, places=6)

    def test_shell_and_contract(self):
        args = fixture()
        shell = hair_shell(*args, 100)
        out = seed_splats(*args, 1000, 100)
        hair = out["hair"]
        self.assertEqual(hair.dtype, np.bool_)
        self.assertEqual(hair.shape, (1000,))
        self.assertTrue(hair.any())
        self.assertTrue(out["offsets"][hair, :2].any())
        np.testing.assert_array_equal(hair, (out["offsets"] != 0).any(1))
        for key in shell:
            np.testing.assert_array_equal(out[key][hair], shell[key])
            self.assertEqual(
                out[key].dtype, np.int64 if key == "face_ids" else np.float32
            )
            self.assertTrue(np.isfinite(out[key]).all())
        np.testing.assert_allclose(out["bary"].sum(1), 1, atol=1e-6)
        self.assertTrue((out["bary"] >= 0).all() and (out["scales"] > 0).all())
        self.assertTrue(((out["rgb"] >= 0) & (out["rgb"] <= 1)).all())
        self.assertFalse(out["offsets"][~hair].any())
        for budgets in [(0, 0), (10, -1), (False, 1), (10, 1.5)]:
            with self.assertRaises(ValueError):
                seed_splats(*args, *budgets)


if __name__ == "__main__":
    unittest.main()
