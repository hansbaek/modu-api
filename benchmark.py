"""Measure the local Chat Completions bridge. No requests unless --live is set."""
import argparse
import asyncio
import json
from pathlib import Path
import time
import uuid

PROMPT = "타입스크립트에 대해 자세히 설명하고 n번째 피보나치 수열의 값을 출력하는 함수를 작성하라"
MODELS = ("adot", "kakao", "goover")


def cases(prefix, prompt):
    for index, model in enumerate(MODELS):
        for session in ("A", "B"):
            rid = f"{prefix}-{session}"
            content = prompt if session == "A" else [{"type": "text", "text": prompt}]
            request = dict(model=model, messages=[dict(role="user", content=content)])
            mode = (index + int(session == "B")) % 3
            if mode != 1:
                request["extra_body"] = {"request_id": rid}
            if mode != 0:
                request["extra_headers"] = {"X-Request-ID": rid}
            if session == "B":
                request.update(stream=False, n=1)
            yield session, rid, request


async def measure(client, requests, count):
    async def ask(session, rid, request):
        row = dict(model=request["model"], session=session)
        start = time.perf_counter()
        try:
            raw = await client.chat.completions.with_raw_response.create(**request)
            elapsed = time.perf_counter() - start
            value = raw.parse()
            choice = value.choices[0]
            text = choice.message.content
            sent = int(raw.headers["X-Modu-Submitted-At-Ms"])
            done = int(raw.headers["X-Modu-Completed-At-Ms"])
            valid = (value.model == request["model"] and value.request_id == rid
                     and choice.finish_reason == "stop" and bool(text.strip()) and done >= sent > 0)
            if not valid:
                raise ValueError("Invalid completion")
            row.update(http=raw.status_code, session_reused=value.session_reused,
                       elapsed_ms=round(elapsed * 1000), submitted_ms=sent, completed_ms=done)
            return row, text
        except Exception as exc:
            row.update(http=getattr(exc, "status_code", None), error=type(exc).__name__,
                       code=getattr(exc, "code", None), elapsed_ms=round((time.perf_counter()-start)*1000))
            return row, None

    start = time.perf_counter()
    responses = await asyncio.gather(*(ask(*case) for case in requests))
    wall = time.perf_counter() - start
    rows = []
    for row, text in responses:
        rows.append(row)
        if text is None:
            continue
        tokens = count(text)
        duration = row["completed_ms"] - row["submitted_ms"]
        row.update(output_tokens=tokens, api_tps=round(tokens*1000/max(1,row["elapsed_ms"]),2),
                   send_to_done_tps=round(tokens*1000/duration,2) if duration else None,
                   mentions_fibonacci="fibo" in text.lower() or "피보나치" in text)

    def overlap(group):
        if len(group) < 2 or any("error" in row for row in group):
            return None
        return max(0, min(r["completed_ms"] for r in group) - max(r["submitted_ms"] for r in group))

    grouped = {model: overlap([r for r in rows if r["model"] == model]) for model in MODELS}
    grouped["all"] = overlap(rows)
    total = sum(row.get("output_tokens", 0) for row in rows)
    return dict(rows=rows, wall_ms=round(wall*1000), overlap_ms=grouped,
                all_responses_tps=round(total/wall,2))


async def live(requests):
    import httpx
    import openai
    import tiktoken
    enc = tiktoken.get_encoding("o200k_base")
    key = Path(__file__).with_name(".api-key").read_text(encoding="utf-8").strip()
    async with openai.AsyncOpenAI(api_key=key, base_url="http://127.0.0.1:18765/v1",
                                  http_client=httpx.AsyncClient(trust_env=False),
                                  max_retries=0, timeout=200) as client:
        data = await measure(client, requests, lambda s: len(enc.encode_ordinary(s)))
    return dict(tokenizer="o200k_base", openai=openai.__version__, **data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true", help="Submit six messages to the signed-in services")
    parser.add_argument("--prefix", default="bench-" + uuid.uuid4().hex[:12])
    parser.add_argument("--prompt", default=PROMPT)
    args = parser.parse_args()
    if not args.prefix.isascii() or not args.prefix.isprintable() or not 1 <= len(args.prefix) <= 126 or args.prefix != args.prefix.strip():
        parser.error("--prefix requires 1-126 printable ASCII characters without surrounding spaces")
    batch = list(cases(args.prefix, args.prompt))
    output = asyncio.run(live(batch)) if args.live else dict(preview=[r for _, _, r in batch])
    print(json.dumps(dict(prefix=args.prefix, **output), indent=2, ensure_ascii=False))
    if args.live and any("error" in row for row in output["rows"]):
        raise SystemExit(1)
