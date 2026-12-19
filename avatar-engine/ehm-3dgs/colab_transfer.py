"""Use the authenticated google-colab-cli 0.8.1 Docker state. Never print proxy URLs."""

import argparse
import hashlib
import json
import os
import re
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from colab_cli.common import AuthProvider, SessionState, State
from colab_cli.contents import ContentsClient

CHUNK = 6 << 20


def session(name, attach):
    state = State()
    state.auth_provider = AuthProvider.ADC
    if attach:
        # CLI 0.8.1 lists browser sessions but does not insert them into its store.
        candidates = [
            a for a in state.client.list_assignments() if a.accelerator.value == "A100"
        ]
        if len(candidates) != 1 or name in state.store.list():
            raise ValueError("Need one unambiguous browser A100 and a new local name")
        a = candidates[0]
        proxy = a.runtime_proxy_info
        if not proxy or not proxy.token or not proxy.url:
            raise ValueError("Colab did not provide a runtime connection")
        state.store.add(
            SessionState(
                name=name,
                token=proxy.token,
                url=proxy.url,
                endpoint=a.endpoint,
                token_expires_at=proxy.expires_at(),
                variant=a.variant.name,
                accelerator=a.accelerator.value,
                machine_shape=a.machine_shape.name,
            )
        )
    s = state.get_session(name)
    if s.accelerator != "A100":
        raise ValueError("Expected A100")
    return ContentsClient(s)


def transfer(client, remote, local, upload, sha=None, workspace="creator07"):
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}", remote):
        raise ValueError("Invalid transfer name")
    if not re.fullmatch(r"creator[0-9]+", workspace):
        raise ValueError("Invalid transfer workspace")
    root = f"content/{workspace}/{remote}"
    if upload:
        n = (local.stat().st_size + CHUNK - 1) // CHUNK
        with local.open("rb") as src:
            sha = hashlib.file_digest(src, "sha256").hexdigest()
    else:
        if (
            local.exists()
            or local.is_symlink()
            or not re.fullmatch("[0-9a-f]{64}", sha or "")
        ):
            raise ValueError("Require new target and SHA-256 from the running session")
        with tempfile.TemporaryDirectory() as tmp:
            idx = Path(tmp) / "index.json"
            client.download(root + "/index.json", str(idx))
            info = json.loads(idx.read_bytes())
        if info["sha"] != sha:
            raise ValueError("Digest mismatch")
        n = info["count"]
    if type(n) is not int or not 1 <= n <= 512:
        raise ValueError("Unexpected chunk count")

    def copy(i):
        with tempfile.TemporaryDirectory() as tmp:
            part = Path(tmp) / "piece"
            if upload:
                with local.open("rb") as src:
                    src.seek(i * CHUNK)
                    part.write_bytes(src.read(CHUNK))
            for attempt in range(4):
                try:
                    if upload:
                        client.upload(str(part), f"{root}.{i:04d}")
                        return b""
                    client.download(f"{root}/{i:04d}.bin", str(part))
                    if not 0 < part.stat().st_size <= CHUNK:
                        raise ValueError("Invalid chunk size")
                    return part.read_bytes()
                except Exception:
                    if attempt == 3:
                        raise
                    time.sleep(2**attempt)

    with ThreadPoolExecutor(max_workers=4) as pool:
        if upload:
            list(pool.map(copy, range(n)))
        else:
            with tempfile.NamedTemporaryFile(dir=local.parent) as tmp:
                h = hashlib.sha256()
                for block in pool.map(copy, range(n)):
                    tmp.write(block)
                    h.update(block)
                tmp.flush()
                if h.hexdigest() != sha:
                    raise ValueError("Corrupt transfer")
                if os.geteuid() == 0:
                    os.fchown(tmp.fileno(), 65532, 65532)
                local.hardlink_to(tmp.name)
    print(remote, n, sha, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("attach", "upload", "download"))
    parser.add_argument("--session", default="creator07")
    parser.add_argument("--workspace", default="creator07")
    parser.add_argument("--remote")
    parser.add_argument("--local", type=Path)
    parser.add_argument("--sha")
    args = parser.parse_args()
    try:
        client = session(args.session, args.action == "attach")
        if args.action != "attach":
            transfer(
                client,
                args.remote,
                args.local,
                args.action == "upload",
                args.sha,
                args.workspace,
            )
    except Exception as exc:  # noqa: BLE001 - prevent URL disclosure from any client library
        # Requests exceptions may contain a private runtime URL or proxy token.
        raise SystemExit(f"Colab transfer failed ({type(exc).__name__})") from None
