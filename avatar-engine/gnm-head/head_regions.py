"""Triangle labels for the unmodified Google GNM v4 head topology."""

import numpy as np

_LIDS = ("eyelid_shrinkwrap", "eyelid_thickness", "eyelid_keepabove")


def face_regions(gnm, landmark_indices: np.ndarray) -> np.ndarray:
    """Return uint8 labels in gnm.triangles order.

    0 skin/default, 1 eyes, 2 lids, 3 upper teeth, 4 lower teeth, 5 tongue,
    6 lips. IDs 7 (hair shell) and 8 (torso) stay reserved.
    Registers missing Google fitter lid groups on the NumPy model once.
    """
    if gnm.major_version != "4" or gnm.variant != "head" or gnm.num_vertices != 17821:
        raise ValueError("Expected the complete GNM v4 head")
    faces = gnm.triangles
    if (
        faces.ndim != 2
        or faces.shape[1] != 3
        or not faces.size
        or faces.dtype.kind not in "iu"
        or faces.min() < 0
        or faces.max() >= gnm.num_vertices
    ):
        raise ValueError("Expected valid GNM triangle indices")
    if (
        landmark_indices.shape != (729,)
        or landmark_indices.dtype.kind not in "iu"
        or landmark_indices.min() < 0
        or landmark_indices.max() >= gnm.num_vertices
    ):
        raise ValueError("Expected 729 GLR v4 vertex indices in range")

    group = gnm.vertex_group_mask
    tongue = group("tongue")
    # GLR dense_663_with_tongue has 66 tongue points, independent of ordering.
    if np.count_nonzero(tongue[landmark_indices]) != 66:
        raise ValueError("GLR landmarks do not match the GNM tongue")

    if not all(name in gnm.vertex_group_names for name in _LIDS):
        from gnm.prediction.gnm_loader import register_fitter_vertex_groups

        register_fitter_vertex_groups(gnm, group_names=_LIDS)

    regions = np.zeros(len(faces), dtype=np.uint8)
    skin = group("skin")[faces].all(axis=1)
    regions[group("eye_interiors", "eye_exteriors")[faces].all(axis=1)] = 1
    # Keep even a single inner contact vertex out of the skin texture.
    regions[skin & group(*_LIDS)[faces].any(axis=1)] = 2

    # Google GNM Studio includes mixed tooth/gum faces, never pure gums.
    teeth = group("teeth")[faces].any(axis=1)
    regions[teeth & group("upper_teeth_and_gums")[faces].all(axis=1)] = 3
    regions[teeth & group("lower_teeth_and_gums")[faces].all(axis=1)] = 4
    regions[tongue[faces].all(axis=1)] = 5
    lips = group("upper_lip_region", "lower_lip_region")
    regions[skin & lips[faces].all(axis=1)] = 6
    return regions
