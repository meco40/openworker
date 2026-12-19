import unittest
from collections import Counter
from pathlib import Path

import numpy as np
from neck_bridge import bridge, neck_mask


def ring(n, height, phase=0.0):
    theta = np.arange(n) * (2 * np.pi / n) + phase
    return np.column_stack(
        (0.06 * np.cos(theta), np.full(n, height), 0.05 * np.sin(theta))
    )


def cap(n, center, start=0):
    return [[center, start + i, start + (i + 1) % n] for i in range(n)]


def fixture(n=24, m=17):
    k = np.array([[[800, 0, 320], [0, 800, 240], [0, 0, 1]]], np.float32)
    hv = np.vstack((ring(n, 0), [0, -0.12, 0])) + [0, 0, 1]
    head = {
        "vertices": hv[None].astype(np.float32),
        "triangles": np.array(cap(n, n), np.int32),
        "K": k,
    }
    body = np.zeros((10595, 3))
    faces = cap(m, 9 * m)
    for r in range(9):
        body[r * m : (r + 1) * m] = ring(m, 0.016 + r * 0.02, 0.38)
        if r:
            for i in range(m):
                a, b = (r - 1) * m + i, (r - 1) * m + (i + 1) % m
                faces.extend([[b, a, a + m], [b, a + m, b + m]])
    body[9 * m : 9 * m + 2, 1] = [-0.1, 0.2]
    faces.extend(f[::-1] for f in cap(m, 9 * m + 1, 8 * m))
    return {
        "head": head,
        "body_vertices": (body + [0, 0, 1])[None].astype(np.float32),
        "body_faces": np.array(faces, np.int64),
        "body_K": k.copy(),
        "body_head_ids": np.r_[0:m, 9 * m],
        "head_regions": np.zeros(n, np.uint8),
    }


class NeckBridgeTest(unittest.TestCase):
    def test_closed_oriented_compact_photo(self):
        for n, m in [(24, 17), (25, 32), (20, 20)]:
            data = fixture(n, m)
            before = data["body_vertices"].copy()
            out = bridge(**data)
            v, f, labels = out["vertices"], out["triangles"], out["regions"]
            self.assertEqual(v.shape, (1, n + 1 + 9 * m + 1, 3))
            self.assertEqual(
                (v.dtype, f.dtype, labels.dtype), (np.float32, np.int32, np.uint8)
            )
            np.testing.assert_array_equal(v[:, : n + 1], data["head"]["vertices"])
            np.testing.assert_array_equal(before, data["body_vertices"])
            np.testing.assert_array_equal(np.unique(f), np.arange(v.shape[1]))
            np.testing.assert_array_equal(
                labels, np.r_[np.zeros(n), np.full(len(f) - n, 8)]
            )
            edges = Counter(
                (a, b) for face in f for a, b in zip(face, np.roll(face, -1))
            )
            for (a, b), count in edges.items():
                self.assertEqual((count, edges[b, a]), (1, 1))
            self.assertEqual(out["quality"]["seam_faces"], n + m)
            self.assertEqual(out["quality"]["removed_faces"], m)

    def test_different_intrinsics_twist_and_reuse(self):
        data = fixture()
        initial = bridge(**data)
        h = data["head"]
        h["K"] = h["K"].repeat(2, axis=0)
        h["vertices"] = h["vertices"].repeat(2, axis=0)
        a = 0.35
        c, s = np.cos(a), np.sin(a)
        h["vertices"][1] = (h["vertices"][1] - [0, 0, 1]) @ [
            [c, 0, s],
            [0, 1, 0],
            [-s, 0, c],
        ] + [0, 0, 1]
        data["body_K"] = h["K"].copy()
        data["body_K"][:, 0, 0] = 780
        data["body_K"][:, 0, 2] += 5
        data["body_vertices"] = data["body_vertices"].repeat(2, axis=0)
        data["body_vertices"][..., 2] += 0.02
        out = bridge(**data, seam=initial["seam"])
        np.testing.assert_array_equal(out["triangles"], initial["triangles"])
        v = out["vertices"]
        self.assertGreater(np.linalg.norm(v[1, 25] - v[0, 25]), 0.01)
        np.testing.assert_array_equal(v[0, -1], v[1, -1])
        np.testing.assert_allclose(v[0, -1, 0], 5 / 800, atol=1e-6)
        self.assertGreater(out["quality"]["max_correction_m"], 0)

    def test_other_skin_opening_requires_mask(self):
        data = fixture()
        h = data["head"]
        h["triangles"] = np.vstack((h["triangles"], [25, 26, 27]))
        h["vertices"] = np.concatenate((h["vertices"], h["vertices"][:, :3]), axis=1)
        data["head_regions"] = np.zeros(25, np.int32)
        with self.assertRaisesRegex(ValueError, "Ambiguous"):
            bridge(**data)
        out = bridge(**data, head_neck_mask=np.arange(28) < 24)
        self.assertEqual(out["regions"].dtype, np.uint8)
        np.testing.assert_array_equal(out["triangles"][:25], h["triangles"])

    def test_invalid_inputs(self):
        for key, value in (
            ("body_head_ids", np.array([0, 1, 2])),
            ("head_regions", np.full(24, 8)),
            ("body_K", np.zeros((1, 3, 3), np.float32)),
            ("seam", np.zeros(17)),
            ("body_vertices", np.zeros((1, 10, 3))),
        ):
            with self.subTest(key=key), self.assertRaises(ValueError):
                bridge(**(fixture() | {key: value}))
        data = fixture()
        data["body_faces"][0] = data["body_faces"][0, ::-1]
        with self.assertRaisesRegex(ValueError, "wound"):
            bridge(**data)
        data = fixture()
        data["body_vertices"][:, :, 0] += 0.2
        with self.assertRaisesRegex(ValueError, "correction"):
            bridge(**data)

    def test_incompatible_winding_and_duplicate_face(self):
        data = fixture()
        data["body_faces"] = data["body_faces"][:, ::-1]
        with self.assertRaisesRegex(ValueError, "orientation"):
            bridge(**data)
        data = fixture()
        data["body_faces"] = np.vstack((data["body_faces"], data["body_faces"][0]))
        with self.assertRaisesRegex(ValueError, "Non-manifold"):
            bridge(**data)

    def test_tilt_tracks_head_and_leaves_distant_torso_fixed(self):
        data = fixture()
        first = bridge(**data)
        h = data["head"]
        c, s = np.cos(0.2), np.sin(0.2)
        h["vertices"][0] = (h["vertices"][0] - [0, 0, 1]) @ [
            [c, s, 0],
            [-s, c, 0],
            [0, 0, 1],
        ] + [0, 0, 1]
        out = bridge(**data, seam=first["seam"])
        self.assertAlmostEqual(
            out["quality"]["max_axis_angle_deg"], np.degrees(0.2), places=4
        )
        rim = out["vertices"][0, 25:42]
        np.testing.assert_allclose(
            rim @ [-s, c, 0], out["quality"]["strip_width_m"], atol=1e-7
        )
        np.testing.assert_array_equal(
            out["vertices"][:, -18:], first["vertices"][:, -18:]
        )

    def test_offline_google_neck_boundary(self):
        from neck_bridge import _boundary, _loop

        root = Path("/models")
        if not (root / "gnm-v4").is_dir():
            root = Path(__file__).resolve().parents[2] / ".local/creator20/gnm-models"
        path = root / "gnm-v4/v4_0/gnm_head.npz"
        if not path.is_file():
            self.skipTest("Local GNM v4 head required")
        try:
            from gnm.shape import gnm_numpy
        except ModuleNotFoundError as error:
            self.skipTest(str(error))
        gnm = gnm_numpy.GNM.from_custom_file(path)
        edges, _ = _boundary(gnm.triangles)
        rim = _loop(edges[neck_mask(gnm)[edges].all(axis=1)])
        self.assertGreaterEqual(len(rim), 3)


if __name__ == "__main__":
    unittest.main()
