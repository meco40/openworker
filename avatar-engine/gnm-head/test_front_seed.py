import unittest

import torch
from front_seed import _indices, make_seed
from triangle_splats import TriangleSplats


def _speech():
    # Forehead, cheeks, chin, eyes, lids, dental arches, tongue and lips.
    patches = [
        (43, 13),
        (31, 51),
        (61, 51),
        (45, 88),
        (35, 40),
        (60, 40),
        (45, 39),
        (46, 67),
        (46, 74),
        (53, 70),
        (38, 70),
        (45, 5),
        (45, 105),
        (15, 50),
        (31, 51),
        (55, 55),
        (48, 56),
    ]
    labels = torch.tensor(
        [0, 0, 0, 0, 1, 1, 2, 3, 4, 5, 6, 0, 0, 7, 0, 8, 0], dtype=torch.uint8
    )
    faces = torch.arange(3 * len(labels), dtype=torch.int32).reshape(-1, 3)
    vertices = torch.tensor(
        [
            (u / 500, v / 500, 1.0)
            for x, y in patches
            for u, v in ((x, y), (x + 5, y), (x, y + 5))
        ]
    )
    vertices[faces[14]] *= 1.1  # Behind the cheek.
    rgb = (
        torch.tensor([185, 140, 110], dtype=torch.uint8)[:, None, None]
        .expand(3, 120, 100)
        .clone()
    )
    rgb[:, :11] = 15
    alpha = torch.full((1, 120, 100), 255, dtype=torch.uint8)
    alpha[:, 56:61, 48:53] = 0
    frames = []
    for i in range(24):
        v = vertices.clone()
        if i == 9:
            v[faces[8], 1] += 0.008
        else:
            v[faces[9]] = vertices[faces[1]] * 1.1
        frames.append(
            {
                "vertices": v,
                "K": torch.diag(torch.tensor([500.0, 500.0, 1.0])),
                "rgb": rgb,
                "alpha": alpha,
            }
        )
    return frames, faces, labels


class FrontSeedTest(unittest.TestCase):
    def test_visible_face_only(self):
        frames, faces, labels = _speech()
        selected = _indices(frames, faces.numpy(), labels.numpy())
        self.assertIn(9, selected)
        self.assertEqual([i // 4 for i in selected], list(range(6)))
        model = make_seed(frames, faces, labels)
        self.assertIsInstance(model, TriangleSplats)
        self.assertTrue(all(p.requires_grad for p in model.parameters()))
        self.assertTrue(torch.equal(model.triangles, faces))
        self.assertFalse(model.hair.any())
        self.assertEqual(set(model.face_ids.unique().tolist()), set(range(11)))
        self.assertLessEqual(len(model.face_ids), 180000)
        self.assertGreater(torch.bincount(model.labels).min().item(), 4000)
        torch.testing.assert_close(
            model.rgb, torch.tensor([185, 140, 110]).expand_as(model.rgb) / 255
        )
        other = make_seed(frames, faces.numpy(), labels.numpy())
        for key, value in model.state_dict().items():
            self.assertTrue(torch.equal(value, other.state_dict()[key]), key)
            self.assertEqual(value.device, frames[0]["vertices"].device)

    def test_empty_matte(self):
        frames, faces, labels = _speech()
        frames[0]["alpha"].zero_()
        with self.assertRaisesRegex(ValueError, "No visible"):
            make_seed(frames[:1], faces, labels)


if __name__ == "__main__":
    unittest.main()
