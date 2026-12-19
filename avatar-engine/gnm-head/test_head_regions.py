import json
import unittest
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from head_regions import face_regions

_LOCAL = Path(__file__).resolve().parent.parent.parent / ".local/creator20"


class HeadRegionsTest(unittest.TestCase):
    def setUp(self):
        # Small face sample with separate shells, mixed tooth edges and pure gums.
        groups = {
            "skin": [0, 1, 2, 432, 605, 568, 10719, 10720, 10799, 4574, 4575, 4576],
            "eye_interiors": [3, 4, 5],
            "eye_exteriors": [6, 7, 8],
            "upper_teeth_and_gums": [9, 10, 11, 12],
            "lower_teeth_and_gums": [13, 14, 15, 16],
            "teeth": [9, 13],
            "tongue": range(14774, 14840),
            "upper_lip_region": [10719, 10720, 10799],
            "lower_lip_region": [4574, 4575, 4576],
            "eyelid_shrinkwrap": [432],
            "eyelid_thickness": [605],
            "eyelid_keepabove": [568],
        }
        self.masks = {k: np.isin(np.arange(17821), v) for k, v in groups.items()}
        self.head = SimpleNamespace(
            major_version="4",
            variant="head",
            num_vertices=17821,
            vertex_group_names=groups.keys(),
            vertex_group_mask=lambda *names: np.logical_or.reduce(
                [self.masks[n] for n in names]
            ),
            triangles=np.array(
                [
                    [0, 1, 2],
                    [3, 4, 5],
                    [6, 7, 8],
                    [0, 1, 432],
                    [0, 1, 605],
                    [0, 1, 568],
                    [9, 10, 11],
                    [10, 11, 12],
                    [13, 14, 15],
                    [14, 15, 16],
                    [14774, 14775, 14776],
                    [10719, 10720, 10799],
                    [4574, 4575, 4576],
                ],
                dtype=np.int32,
            ),
        )
        self.indices = np.r_[0:663, 14774:14840].astype(np.int32)

    def test_triangle_order_and_material_boundaries(self):
        labels = face_regions(self.head, self.indices)
        self.assertEqual(labels.dtype, np.uint8)
        np.testing.assert_array_equal(labels, [0, 1, 1, 2, 2, 2, 3, 0, 4, 0, 5, 6, 6])

    def test_reject_invalid_glr(self):
        for bad in (
            self.indices[:-1],
            self.indices.astype(float),
            np.arange(729),
            np.r_[-1, self.indices[1:]],
            np.r_[17821, self.indices[1:]],
        ):
            with self.subTest(first=bad[0]), self.assertRaises(ValueError):
                face_regions(self.head, bad)

    def test_reject_negative_triangle_index(self):
        self.head.triangles[0, 0] = -1
        with self.assertRaisesRegex(ValueError, "triangle"):
            face_regions(self.head, self.indices)

    def test_google_lid_groups_and_sparse_landmarks(self):
        source = _LOCAL / "09/GNM/gnm"
        if not source.is_dir():
            self.skipTest("Google GNM source checkout required")
        for name in ("eyelid_shrinkwrap", "eyelid_thickness", "eyelid_keepabove"):
            with np.load(
                source / f"prediction/data/fitter/vertex_groups/{name}.npz"
            ) as data:
                self.masks[name] = data[name] > 0
        sparse = np.loadtxt(source / "shape/data/landmarks/head_sparse_68.txt")
        self.head.triangles = sparse[:, ::2].astype(np.int32)
        self.masks["skin"][self.head.triangles] = True
        labels = face_regions(self.head, self.indices)
        np.testing.assert_array_equal(np.flatnonzero(labels == 2), np.arange(36, 48))

        # Exercise every inner contact on a boundary face with two skin vertices.
        inner = np.flatnonzero(self.masks["eyelid_shrinkwrap"])
        self.assertEqual(len(inner), 80)
        self.masks["skin"][inner] = True
        self.head.triangles = np.column_stack((inner, np.tile([0, 1], (len(inner), 1))))
        self.assertTrue((face_regions(self.head, self.indices) == 2).all())

    def test_offline_v4_head(self):
        root = Path("/models")
        if not (root / "gnm-v4").is_dir():
            root = _LOCAL / "gnm-models"
        model = root / "gnm-v4/v4_0/gnm_head.npz"
        metadata = root / "glr-v4/v4_0/tflite/glr_head_large/metadata.json"
        if not model.is_file() or not metadata.is_file():
            self.skipTest("Local GNM and GLR v4 assets required")
        try:
            from gnm.shape import gnm_numpy
        except ModuleNotFoundError as error:
            self.skipTest(str(error))

        head = gnm_numpy.GNM.from_custom_file(model)
        task = json.loads(metadata.read_bytes())["signatures"][0]["tasks"][0]
        indices = np.asarray(task["landmarks"]["landmark_indices"])
        labels = face_regions(head, indices)
        np.testing.assert_array_equal(np.unique(labels), np.arange(7))
        for group, label in (
            ("irises", 1),
            ("eye_exteriors", 1),
            ("eyelid_shrinkwrap", 2),
            ("eyelid_thickness", 2),
            ("tongue", 5),
        ):
            touching = head.vertex_group_mask(group)[head.triangles].any(axis=1)
            self.assertTrue(touching.any() and (labels[touching] == label).all(), group)
        teeth = head.vertex_group_mask("teeth")[head.triangles].any(axis=1)
        np.testing.assert_array_equal(np.isin(labels, [3, 4]), teeth)
        for jaw, label in (("upper_teeth_and_gums", 3), ("lower_teeth_and_gums", 4)):
            self.assertTrue(
                head.vertex_group_mask(jaw)[head.triangles[labels == label]].all()
            )


if __name__ == "__main__":
    unittest.main()
