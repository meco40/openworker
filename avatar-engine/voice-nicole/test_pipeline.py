"""Assert-based checks of the pure helpers. Run inside the image: python -m test_pipeline"""

import json
import tempfile
from pathlib import Path

import evaluate as ev
import finetune as ft
import prepare_data as pd

groups = pd.group_segments(
    [{"start": 0, "end": 2}, {"start": 2.5, "end": 4}, {"start": 9, "end": 10}, {"start": 20, "end": 30}],
    max_sec=12,
    max_gap=1.0,
)
assert [len(g) for g in groups] == [2, 1, 1], groups
assert ev.wer("ich bin hier", "ich bin da") == 1 / 3
assert ev.wer("a b", "") == 1.0
with tempfile.TemporaryDirectory() as d:
    folder = Path(d)
    (folder / "train.jsonl").write_text(json.dumps({"audio": "wavs/a.wav", "ref_audio": "ref.wav", "text": "x"}) + "\n", encoding="utf-8")
    row = ft.load_rows(folder / "train.jsonl")[0]
    assert Path(row["audio"]).is_absolute() and row["audio"].endswith(str(Path("wavs") / "a.wav")), row
    assert Path(row["ref_audio"]) == (folder / "ref.wav").resolve(), row
print("test_pipeline ok")
