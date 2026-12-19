import unittest

import numpy as np
from hair_shell import _project, hair_shell


def fixture(extra=18):
    # Rectangular skull, narrower neck and broad shoulders, in metres.
    vertices, faces, labels = [], [], []
    for radius, y, depth in (
        (0.08, -0.12, 0.08),
        (0.08, 0.07, 0.08),
        (0.045, 0.12, 0.045),
        (0.045, 0.17, 0.045),
        (0.21, 0.22, 0.09),
        (0.21, 0.35, 0.09),
    ):
        n = len(vertices)
        vertices.extend(
            (x * radius, y, z * depth) for x, z in ((-1, -1), (1, -1), (1, 1), (-1, 1))
        )
        if not n:
            faces.extend(((0, 1, 2), (0, 3, 2)))  # opposite windings
            labels.extend((0, 0))
        else:
            for a in range(n, n + 4):
                b = n + (a + 1) % 4
                faces.extend(((a, b, a - 4), (b, b - 4, a - 4)))
                labels.extend((8 if n >= 16 else 0,) * 2)
    for region in range(1, 8):
        faces.append((0, 1, 2))
        labels.append(region)

    photos = {}
    for name, angle in {
        "front": 0,
        "left45": -45,
        "right45": 45,
        "portrait_34": 32,
        "smile_teeth": 2,
        "frown": -3,
    }.items():
        s, c = np.sin(np.deg2rad(angle)), np.cos(np.deg2rad(angle))
        v = np.array(vertices) @ [[c, 0, s], [0, 1, 0], [-s, 0, c]]
        v[:, 2] += 1
        k = np.array([[500, 1.5, 144], [0, 500, 96], [0, 0, 1]], np.float32)
        y, x = np.indices((256, 288))
        dx = np.abs(x - 144)
        width = np.ceil(np.max(500 * abs(v[:8, 0]) / v[:8, 2]))
        alpha = np.zeros(x.shape, np.uint8)
        alpha[((dx <= width + extra) & (y >= 30 - extra)) | (y > 203)] = 255
        rgb = np.full((*alpha.shape, 3), [32, 24, 12], np.uint8)
        rgb[(dx < 30) & (y > 45)] = [230, 160, 122]
        rgb[alpha == 0] = [255, 0, 255]
        photos[name] = {
            "vertices": v.astype(np.float32),
            "K": k,
            "rgb": rgb,
            "alpha": alpha,
        }
    return photos, np.array(faces, np.int32), np.array(labels, np.uint8)


def reconstruct(result, v, faces):
    tri = v[faces[result["face_ids"]]]
    a, b, c = tri.transpose(1, 0, 2)
    e1, e3 = b - a, np.cross(b - a, c - a)
    for e in (e1, e3):
        e /= np.linalg.norm(e, axis=1, keepdims=True)
    axes = np.stack((e1, np.cross(e3, e1), e3), axis=1)
    return (
        tri * result["bary"][:, :, None] + axes * result["offsets"][:, :, None]
    ).sum(1)


class HairShellTest(unittest.TestCase):
    def test_google_camera_closed_form(self):
        # gnm.prediction.fitter.camera_test, after world-to-camera translation.
        k = np.array([[500, 1.5, 320], [0, 400, 240], [0, 0, 1]])
        np.testing.assert_allclose(
            _project(np.array([[2.0, 4.0, 2.0]]), k), [[823, 1040]]
        )

    def test_bound_shell(self):
        photos, faces, regions = fixture()
        original = faces.copy()
        out = hair_shell(photos, faces, regions, 800)
        np.testing.assert_array_equal(faces, original)
        ids = out["face_ids"]
        self.assertEqual(ids.dtype, np.int64)
        self.assertLessEqual(len(ids), 800)
        self.assertEqual(set(regions[ids]), {0, 8})
        for key in ("bary", "offsets", "scales", "rgb"):
            self.assertEqual(out[key].shape, (len(ids), 3))
            self.assertEqual(out[key].dtype, np.float32)
            self.assertTrue(np.isfinite(out[key]).all())
        np.testing.assert_allclose(out["bary"].sum(1), 1, atol=1e-6)
        self.assertTrue((out["bary"] >= 0).all())
        self.assertTrue((out["scales"] > 0).all())
        np.testing.assert_allclose(
            out["rgb"] * 255, np.tile([32, 24, 12], (len(ids), 1))
        )
        front = reconstruct(out, photos["front"]["vertices"], faces)
        self.assertTrue({0, 1}.issubset(ids))
        self.assertTrue((front[ids < 2, 1] < -0.12).all())
        self.assertTrue((front[:, 2] > 1.08).any())
        self.assertTrue(((ids >= 18) & (ids < 26)).any())  # neck
        self.assertTrue((front[:, 1] > 0.12).any())
        for photo in photos.values():
            points = reconstruct(out, photo["vertices"], faces)
            x, y = _project(points, photo["K"]).astype(int).T
            self.assertTrue((photo["alpha"][y, x] == 255).all())

    def test_adaptive_and_clean(self):
        def crown(extra):
            photos, faces, regions = fixture(extra)
            out = hair_shell(photos, faces, regions, 600)
            return np.median(abs(out["offsets"][out["face_ids"] < 2, 2]))

        self.assertGreater(crown(20), crown(9) + 0.01)
        photos, faces, regions = fixture()
        photos["left45"]["alpha"][:] = 120
        out = hair_shell(photos, faces, regions, 100)
        self.assertEqual(out["face_ids"].shape, (0,))
        self.assertEqual(out["offsets"].shape, (0, 3))

    def test_dark_volume_on_both_sides(self):
        photos, faces, regions = fixture()
        out = hair_shell(photos, faces, regions, 2000)
        fill = (out["offsets"][:, :2] != 0).any(1)
        self.assertEqual(set(regions[out["face_ids"][fill]]), {0, 8})
        x, y, z = reconstruct(out, photos["front"]["vertices"], faces)[fill].T
        for side in (-1, 1):
            self.assertTrue(((side * x > 0.08) & (y < 0)).any())  # temple
            gap = (side * x > 0.065) & (side * x < 0.105) & (y > 0.12) & (y < 0.17)
            self.assertGreater(np.ptp(z[gap]), 0.04)
            self.assertTrue(((side * x > 0.08) & (y > 0.17)).any())  # shoulder

        # A single dark view cannot support a volume, even with opaque mattes.
        for name, photo in photos.items():
            if name != "front":
                photo["rgb"][:] = 180
        out = hair_shell(photos, faces, regions, 800)
        self.assertFalse(out["offsets"][:, :2].any())

    def test_no_evidence(self):
        photos, faces, regions = fixture()
        for photo in photos.values():
            photo["alpha"][:] = 255
        self.assertFalse(hair_shell(photos, faces, regions, 50)["face_ids"].size)
        photos, faces, regions = fixture()
        for photo in photos.values():
            photo["rgb"][:] = [230, 160, 122]
        self.assertFalse(hair_shell(photos, faces, regions, 50)["face_ids"].size)
        photos, faces, regions = fixture()
        photos["portrait_34"]["vertices"][:] = [0, 0, 1]
        self.assertFalse(hair_shell(photos, faces, regions, 50)["face_ids"].size)

    def test_budget_and_order(self):
        photos, faces, regions = fixture()
        out = hair_shell(photos, faces, regions, 11)
        self.assertEqual(len(out["face_ids"]), 11)
        reverse = hair_shell(dict(reversed(photos.items())), faces, regions, 11)
        for key in out:
            np.testing.assert_array_equal(out[key], reverse[key])

    def test_invalid_inputs(self):
        photos, faces, regions = fixture()
        self.assertFalse(hair_shell(photos, faces, regions, 0)["face_ids"].size)
        with self.assertRaises(ValueError):
            hair_shell(photos, faces, regions, -1)
        with self.assertRaises(ValueError):
            hair_shell(photos, faces, regions[:-1], 8)
        photos["frown"]["vertices"][0, 2] = np.nan
        with self.assertRaises(ValueError):
            hair_shell(photos, faces, regions, 8)


if __name__ == "__main__":
    unittest.main()
