"""Package a local LAM-20K export for AvatarZ. Run in the LAM mesh container."""

import argparse
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

import trimesh


def occlusion(mesh):
    # Use the original vertex indices. Mesh processing can reorder or merge them.
    parts = sorted(trimesh.graph.connected_components(mesh.edges, min_len=1), key=len)
    if len(mesh.vertices) != 20018 or list(map(len, parts)) != [2178, 2178, 15662]:
        raise ValueError("Unsupported topology. Expected LAM-20K with two separate eyes.")
    regions = {}
    for eye in parts[:2]:
        x = mesh.vertices[eye, 0].mean()
        key = "left_iris" if x > 0 else "right_iris"
        if not abs(x) > 0 or key in regions:
            raise ValueError("Ambiguous left/right eye assignment")
        ranges = []
        for i in sorted(map(int, eye)):
            if ranges and ranges[-1][1] + 1 == i:
                ranges[-1][1] = i
            else:
                ranges.append([i, i])
        regions[key] = ranges
    return regions


def pack(folder, animation, output):
    mesh = trimesh.load(folder / "nature.obj", process=False)
    regions = occlusion(mesh)
    order = folder / "vertex_order.json"
    if sorted(json.loads(order.read_text())) != list(range(len(mesh.vertices))):
        raise ValueError("Invalid vertex order")
    ply = folder / "offset.ply"
    with ply.open("rb") as stream:
        header = stream.read(4096).split(b"end_header")[0].splitlines()
    if b"element vertex 20018" not in header:
        raise ValueError("Unexpected splat count")
    for path in (folder / "skin.glb", animation):
        with path.open("rb") as stream:
            if stream.read(4) != b"glTF":
                raise ValueError(f"Invalid GLB: {path.name}")
    with ZipFile(output, "x", ZIP_DEFLATED) as archive:
        # AvatarZ requires an explicit directory entry, even with nested paths.
        archive.writestr("Master/", b"")
        archive.write(ply, "Master/offset.ply")
        archive.write(folder / "skin.glb", "Master/skin.glb")
        archive.write(order, "Master/vertex_order.json")
        archive.write(animation, "Master/animation.glb")
        archive.writestr("Master/iris_occlusion.json", json.dumps(regions))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("animation", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    pack(args.folder, args.animation, args.output)
