"""LLM 客户端：读取 config.yaml，以 OpenAI 兼容流式协议调用 Claude 中转端点。

关键坑（见 README / 实测）：
- 端点 https://c.loonaai.cn 兼容 OpenAI /v1/chat/completions
- 必须带非默认 User-Agent，否则服务器直接断连
- 偶发 Connection reset，需重试
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import AsyncIterator

import httpx
import yaml

_CONFIG_PATH = Path(__file__).resolve().parent.parent / "config.yaml"


def load_config() -> dict:
    with open(_CONFIG_PATH, "r", encoding="utf-8") as f:
        cfg = yaml.safe_load(f)
    return {
        "api_key": cfg["LLM_API_KEY"],
        "base_url": cfg["BASE_URL"].rstrip("/"),
        "model": cfg["MODEL"],
    }


_CFG = load_config()

# 非默认 UA 是硬性要求，否则连接被重置
_HEADERS = {
    "Authorization": f"Bearer {_CFG['api_key']}",
    "Content-Type": "application/json",
    "Accept": "text/event-stream",
    "User-Agent": "anti-boring-loading/1.0 (httpx)",
}


async def stream_chat(
    messages: list[dict],
    *,
    max_retries: int = 3,
) -> AsyncIterator[str]:
    """流式调用 LLM，逐段 yield 文本增量（已解析出 content delta）。

    上层（orchestrator）负责把这些文本增量包装成 SSE `token` 事件。
    """
    body = {
        "model": _CFG["model"],
        "messages": messages,
        "stream": True,
    }
    url = _CFG["base_url"] + "/v1/chat/completions"

    last_err: Exception | None = None
    for attempt in range(max_retries):
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=20.0)) as client:
                async with client.stream("POST", url, json=body, headers=_HEADERS) as resp:
                    if resp.status_code != 200:
                        text = await resp.aread()
                        raise RuntimeError(f"LLM HTTP {resp.status_code}: {text.decode(errors='ignore')[:200]}")
                    async for line in resp.aiter_lines():
                        if not line or not line.startswith("data:"):
                            continue
                        data = line[len("data:"):].strip()
                        if data == "[DONE]":
                            return
                        try:
                            obj = json.loads(data)
                        except json.JSONDecodeError:
                            continue
                        choices = obj.get("choices") or []
                        if not choices:
                            continue
                        delta = choices[0].get("delta") or {}
                        piece = delta.get("content")
                        if piece:
                            yield piece
            return  # 正常结束
        except (httpx.ConnectError, httpx.ReadError, httpx.RemoteProtocolError) as e:
            last_err = e
            if attempt < max_retries - 1:
                await asyncio.sleep(1.0 * (attempt + 1))
                continue
            raise
    if last_err:
        raise last_err
