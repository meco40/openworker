import unittest
from unittest.mock import patch

import numpy as np
import torch
from appearance_plate import _compose, _similarity
from front_studio import TRAIN, _box, _close_lips, _crop, _pairs, _projection, _restore


class FrontStudioTest(unittest.TestCase):
    def test_close_only_moves_inner_lips_at_small_aperture(self):
        ids = torch.arange(290).reshape(2, 145)
        vertices = torch.ones(3, 291, 3)
        vertices[:, :, 0] = 100
        vertices[:, ids[0], 1] = 70
        vertices[:, ids[1], 1] = 78
        k = torch.eye(3).repeat(3, 1, 1)
        prior = torch.tensor(
            [[50.0, 74.0], [150.0, 74.0], [100.0, 70.0], [100.0, 78.0]]
        ).repeat(3, 1, 1)
        source = prior.clone()
        source[0, 3, 1] = 73
        source[1, 3, 1] = 90
        prior[1, 3, 1] = 95
        before = vertices.clone()
        self.assertEqual(_close_lips(vertices, k, ids, source, prior), 1)
        self.assertTrue(70 < vertices[0, 0, 1] < vertices[0, 145, 1] < 78)
        torch.testing.assert_close(vertices[:, :, 2], before[:, :, 2])
        torch.testing.assert_close(vertices[:, 290], before[:, 290])
        torch.testing.assert_close(vertices[1:], before[1:])
        with self.assertRaises(ValueError):
            _close_lips(vertices, k, ids.zero_(), source, prior)

    def test_restore_keeps_fixed_mesh(self):
        model = torch.nn.Module()
        model.rgb = torch.nn.Parameter(torch.zeros(1, 3))
        model.register_buffer("face_ids", torch.tensor([1]))
        state = {"rgb": torch.ones(1, 3), "face_ids": torch.tensor([1])}
        with patch("front_studio.load_file", return_value=state):
            _restore(model, "test.safetensors")
            torch.testing.assert_close(model.rgb, state["rgb"])
            state["face_ids"][0] = 2
            with self.assertRaisesRegex(ValueError, "Different frontal seed"):
                _restore(model, "test.safetensors")

    def test_pair_windows_stay_in_training_split(self):
        weights = np.zeros(TRAIN)
        for index, start in ((0, 0), (TRAIN - 1, TRAIN - 2)):
            weights[index] = 1
            pair = [("speech", start, False), ("speech", start + 1, True)]
            self.assertEqual(list(_pairs(weights, 8)), [pair * 2] * 2)
            weights[index] = 0
        with self.assertRaises(ValueError):
            list(_pairs(np.ones(TRAIN + 1), 4))
        with self.assertRaises(ValueError):
            list(_pairs(np.ones(TRAIN), 6))

    def test_crop_shifts_intrinsics_and_masks_only_selected_face(self):
        k = torch.tensor([[2.0, 0, 64], [0, 2, 88], [0, 0, 1]])
        vertices = torch.tensor(
            [[-24.0, -32, 2], [23, -32, 2], [23, 31, 2], [-24, 31, 2], [0, -80, 2]]
        )
        rgb = torch.arange(3 * 144 * 128).byte().reshape(3, 144, 128)
        frame = {"K": k.clone(), "vertices": vertices, "rgb": rgb}
        points = _projection(frame, torch.arange(4))
        crop = _crop(frame, points, _box(points))
        self.assertEqual(crop["box"], (24, 40, 80, 96))
        torch.testing.assert_close(frame["K"], k)
        torch.testing.assert_close(
            crop["K"], torch.tensor([[2.0, 0, 40], [0, 2, 48], [0, 0, 1]])
        )
        torch.testing.assert_close(crop["rgb"], rgb[:, 40:136, 24:104])
        mask = torch.zeros((1, 96, 80), dtype=torch.uint8)
        mask[:, 16:80, 16:64] = 255
        torch.testing.assert_close(crop["alpha"], mask)
        other = points.copy()
        other[1:3, 0] += 2
        self.assertNotEqual(_box(points), _box(other))
        window = _box(np.concatenate([points, other]))
        a, b = (_crop(frame, p, window) for p in (points, other))
        torch.testing.assert_close(a["K"], b["K"])
        self.assertEqual(a["alpha"].shape, b["alpha"].shape)
        self.assertEqual(a["alpha"].shape[1:], a["rgb"].shape[1:])

    def test_compose_preserves_hair_and_covers_both_eyes(self):
        plate = np.full((96, 96, 3), 180, np.uint8)
        plate[:12] = 30
        original = plate.copy()
        face = np.full_like(plate, 90)
        face[39:45, 34:40] = 0
        face[39:45, 56:62] = 0
        points = np.array([[48, 12], [84, 48], [48, 84], [12, 48]])
        _compose(plate, face, points)
        y, x = np.ogrid[:96, :96]
        outside = abs(x - 48) + abs(y - 48) > 36
        np.testing.assert_array_equal(plate[outside], original[outside])
        np.testing.assert_array_equal(plate[39:45, 34:62], face[39:45, 34:62])

    def test_similarity_maps_target_back_to_source(self):
        target = np.float32([[2, 4], [8, 4], [5, 7]])
        source = target @ np.float32([[0, 1.2], [-1.2, 0]]) + [14, 3]
        matrix = _similarity(target, source)
        np.testing.assert_allclose(
            target @ matrix[:, :2].T + matrix[:, 2], source, atol=1e-5
        )
        with self.assertRaises(ValueError):
            _similarity(target, target * 2)

    def test_tilt_moves_hair_but_keeps_shoulders_and_clothing_still(self):
        from appearance_plate import _plate

        x = np.arange(320, dtype=np.float32)[None, :]
        y = np.arange(640, dtype=np.float32)[:, None]
        image = np.stack(np.broadcast_arrays(x, y), axis=-1)
        tilt = np.float32([[1, 0.1, -20], [-0.1, 1, 16]])
        plate = _plate(image, tilt, 320, (x, y))
        np.testing.assert_array_equal(plate[100, 160], [150, 100])
        np.testing.assert_array_equal(plate[320:400, :16], image[320:400, :16])
        np.testing.assert_array_equal(plate[320:400, -16:], image[320:400, -16:])
        np.testing.assert_array_equal(plate[540:], image[540:])
        self.assertTrue(260 < plate[320, 260, 0] < 272)


if __name__ == "__main__":
    unittest.main()
