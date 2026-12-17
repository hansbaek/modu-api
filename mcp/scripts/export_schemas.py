"""Export the same schemas used by the runtime and tools/list."""

import json
from pathlib import Path

from kakaosearch.models import KakaoRequest, KakaoResponse


if __name__ == "__main__":
    destination = Path(__file__).resolve().parents[1] / "schemas"
    destination.mkdir(exist_ok=True)
    for name, model in [
        ("kakaosearch.input", KakaoRequest),
        ("kakaosearch.output", KakaoResponse),
    ]:
        (destination / f"{name}.schema.json").write_text(
            json.dumps(model.model_json_schema(), ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n",
        )
