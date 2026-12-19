"""Offline adapter for Pixel-Talk/GUAVA 356067ad0e68521277f5b3a174944b8ea9a92874.

Single subject, float32 metres throughout. GUAVA supplies physical scales,
activated opacity, wxyz rotations and RGB in the first three feature channels.
"""

import torch


@torch.no_grad()
def align_teeth(inferer):
    """Keep the original vertex order shared by FLAME and the SMPL-X faces.

    GUAVA appends the tooth IDs grouped by jaw to the correspondence array,
    while FLAME stores roots and edges interleaved. The checkpoint's neutral
    template already includes this permutation. Undo it exactly once.
    """
    model = inferer.ehm.smplx
    mapping = model.smplx2flame_ind
    first = len(inferer.v_template) - 120
    direct = torch.arange(first, first + 120)
    grouped = direct.view(8, 15)[[0, 2, 4, 5, 1, 3, 6, 7]].flatten()
    if not torch.equal(torch.as_tensor(mapping[-120:]), grouped):
        raise ValueError("Unexpected GUAVA tooth correspondence")
    corrected = inferer.v_template.index_select(
        0, grouped.to(inferer.v_template.device)
    )
    for template in (inferer.v_template, inferer.ehm.v_template):
        template[-120:].copy_(corrected)
    mapping[-120:] = direct.numpy()


def detail_buffers(ubody):
    """Neural features and semantic labels for the same retained primitives."""
    keep = ubody._uv_face_bary.sum(1) != 0
    extra = torch.cat(
        (
            ubody._smplx_features_color[0, :, 3:],
            ubody._uv_features_color[0, keep, 3:],
        )
    ).float()
    model = ubody.ehm.smplx
    mask = ubody.ehm.flame.mask.v
    ids = torch.as_tensor(model.smplx2flame_ind, device=extra.device, dtype=torch.long)
    return {
        "extra": extra,
        "face": ids[mask.face.long()],
        "lips": ids[mask.lips_tight.long()],
        "teeth": ids[mask.teeth.long()],
        "leftEye": ids[mask.left_eye.long()],
        "rightEye": ids[mask.right_eye.long()],
        "leftHand": torch.as_tensor(
            model.smplx2mano_ind["left_hand"], dtype=torch.long
        ),
        "rightHand": torch.as_tensor(
            model.smplx2mano_ind["right_hand"], dtype=torch.long
        ),
    }


def _neutral_vertices(ubody):
    xyz = ubody._smplx_xyz
    if ubody._smplx_offset is not None:
        xyz = xyz + ubody._smplx_offset
    return xyz[0].float()


def canonical_prior(ubody):
    """Return vertex Gaussians followed by UV Gaussians in neutral world space."""
    vertices = _neutral_vertices(ubody)
    faces = ubody.smplx.faces_tensor.to(device=vertices.device, dtype=torch.long)
    binding = ubody._uv_binding_face.to(faces)
    if binding.ndim != 1 or ((binding < 0) | (binding >= len(faces))).any():
        raise ValueError("Invalid UV face binding")
    triangles = faces.index_select(0, binding)
    if ((triangles < 0) | (triangles >= len(vertices))).any():
        raise ValueError("UV anchor outside the neutral mesh")
    bary = ubody._uv_face_bary.to(vertices)
    if (
        bary.shape != (len(binding), 3)
        or (bary < 0).any()
        or not torch.isfinite(bary).all()
    ):
        raise ValueError("Invalid UV barycentric weights")
    # GUAVA rounds the UV vertices to integer texels. A collapsed triangle
    # produces exactly three zero areas. It cannot provide a surface anchor.
    keep = bary.sum(1) != 0
    bary, triangles = bary[keep], triangles[keep]
    if not len(bary) or not torch.allclose(bary.sum(1), torch.ones_like(bary[:, 0])):
        raise ValueError("Invalid UV barycentric weights")
    bary = bary / bary.sum(1, keepdim=True)
    ubody.get_canoical_gaussians()
    if len(ubody._uv_xyz_cano[0]) != len(binding):
        raise ValueError("Expected one face binding per UV Gaussian")

    def combine(vertex, uv):
        return torch.cat((vertex[0], uv[0, keep])).float()

    quats = combine(ubody._smplx_rotation, ubody._uv_rotation_cano)
    norms = quats.norm(dim=1, keepdim=True)
    if (norms == 0).any():
        raise ValueError("Zero quaternion has no rotation")
    scales = combine(ubody._smplx_scaling, ubody._uv_scaling_cano)
    opacity = combine(ubody._smplx_opacity, ubody._uv_opacity_cano).squeeze(1)
    colors = combine(
        ubody._smplx_features_color[..., :3], ubody._uv_features_color[..., :3]
    )
    return {
        "means": torch.cat((vertices, ubody._uv_xyz_cano[0, keep].float())),
        "quats": quats / norms,
        "scales": scales.clamp_min(1e-8),
        "opacities": opacity.clamp(1e-6, 1 - 1e-6),
        "colors": colors.clamp(0, 1),
        "anchors": torch.cat(
            (torch.arange(len(vertices), device=vertices.device), triangles[:, 0])
        ),
        "uvTriangles": triangles,
        "uvBary": bary,
    }


def camera_transforms(ubody, smplx_coeffs, flame_coeffs, world_to_camera):
    """Map neutral world metres to OpenCV camera metres by R @ point + t per vertex."""
    neutral = _neutral_vertices(ubody)
    camera = torch.as_tensor(
        world_to_camera, dtype=neutral.dtype, device=neutral.device
    )
    if camera.shape != (4, 4):
        raise ValueError("Expected world_to_camera [4,4]")
    posed = ubody.ehm(smplx_coeffs, flame_coeffs, static_offset=ubody._smplx_offset)
    target = posed["vertices"][0].float() @ camera[:3, :3].T + camera[:3, 3]
    linear = camera[:3, :3] @ posed["ver_transform_mat"][0, :, :3, :3].float()

    # Project blended skinning onto SO(3), correcting reflections on the weakest axis.
    u, _, vh = torch.linalg.svd(linear)
    sign = torch.linalg.det(u @ vh).sign()
    corrected = u.clone()
    corrected[:, :, 2] *= sign[:, None]
    rotation = corrected @ vh
    # Keep the posed vertex exact even after removing scale and shear.
    translation = target[..., None] - rotation @ neutral[..., None]
    return torch.cat((rotation, translation), dim=2)


@torch.no_grad()
def infer_prior(inferer, ubody_factory, config, source_info):
    """Run an already loaded GUAVA inferer and keep its EHM rig for posing."""
    vertex, uv, _ = inferer(source_info)
    ubody = ubody_factory(config, vertex, uv, pruning=False)
    ubody.init_ehm(inferer.ehm)
    ubody.eval()
    return ubody, canonical_prior(ubody)
