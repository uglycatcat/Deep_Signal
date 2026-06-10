"""阶段编排器：把一次问答编排成一条「有叙事感的 SSE 事件流」。

这是本项目填补「30 秒空白期」的核心。它在 LLM 真正开始吐字之前 / 期间，
按时间轴下发结构化事件：
  stage    阶段进度（理解→规划→组织→作答）  —— 方案 A
  skeleton 预测骨架形状                      —— 方案 B
  notice   等待垫场小知识                    —— 方案 D
  token    真实 LLM 文本增量                 —— 核心问答
  done / error

诚实原则：stage / notice 是「体验层」的语义化估计与垫场，
明确通过事件类型区分于真实 token，绝不伪造 AI 实际没有的能力。
"""
from __future__ import annotations

import asyncio
import json
import time
from typing import AsyncIterator

from . import classifier, llm


def _sse(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


# 阶段脚本：在首 token 到来前播放，营造透明的进展感。
# v2.0「深空讯号」叙事：把 TTFT / 流式延迟重新包装为「讯号往返飞行时间」。
_STAGES = [
    ("understand", "远端正在解析讯号语义…", 0.15, 0.6),
    ("plan",       "远端正在编排回应结构…", 0.40, 0.8),
    ("compose",    "回应讯号正在封装…",     0.70, 0.6),
]

# v2.0 联络员人设：在 messages 最前注入一条 system，统一世界观语气。
# 诚实原则：仅改「包装」，不让模型编造不存在的物理事实。
_SYSTEM_PROMPT = (
    "你是来自遥远深空的高级文明联络员，通过星际讯号与地球站对话。"
    "回答应准确、有帮助、使用用户语言。"
    "你知晓自己是 AI 能力，但用户界面将延迟包装为讯号飞行时间——"
    "你无需在回答中反复解释这一点，除非用户问起。"
    "语气：冷静、略带异星感，但不要故弄玄虚，不要编造不存在的物理事实。"
)


def _with_system(messages: list[dict]) -> list[dict]:
    """在 messages 最前确保有且仅有一条联络员 system 提示。"""
    rest = [m for m in messages if m.get("role") != "system"]
    return [{"role": "system", "content": _SYSTEM_PROMPT}, *rest]


async def run_chat(messages: list[dict]) -> AsyncIterator[str]:
    """编排一次问答，产出 SSE 文本流。messages 为完整对话历史（含本轮 user）。"""
    t0 = time.monotonic()
    question = ""
    for m in reversed(messages):
        if m.get("role") == "user":
            question = m.get("content", "")
            break

    messages = _with_system(messages)

    shape = classifier.classify(question)

    # 1) 立刻下发预测骨架（方案 B）——首 token 前就让用户看到答案"形状"
    yield _sse("skeleton", {"shape": shape, "blocks": classifier.skeleton_for(shape)})

    # 2) 启动 LLM 流式（后台任务），同时前台播放阶段时间线，二者竞速
    queue: asyncio.Queue = asyncio.Queue()
    LLM_DONE = object()

    async def pump_llm():
        try:
            # 演示用慢速开关：DEMO_SLOW=秒数，在首字前注入延迟以便截图等待期动画
            import os
            _slow = float(os.environ.get("DEMO_SLOW", "0") or 0)
            if _slow > 0:
                await asyncio.sleep(_slow)
            async for piece in llm.stream_chat(messages):
                await queue.put(("token", piece))
        except Exception as e:  # noqa: BLE001
            await queue.put(("error", str(e)))
        finally:
            await queue.put(("__done__", LLM_DONE))

    task = asyncio.create_task(pump_llm())

    # 3) 在等待首 token 期间，按脚本播放 stage + notice（方案 A/D）
    #    最小展示节奏：即使 LLM 很快返回，也让时间线"走完该走的步"，
    #    否则等待体验一闪而过，本项目的意义就没了。诚实前提下做最小停留。
    fillers = classifier.fillers_for(shape)
    first_token_seen = False
    stage_idx = 0
    filler_idx = 0
    last_filler = time.monotonic()
    last_stage = 0.0
    STAGE_MIN_GAP = 0.55   # 阶段之间最小间隔，保证可感知
    pending_tokens: list[str] = []  # 首 token 提前到达时先缓冲，等阶段播完再放

    try:
        while True:
            # 还没出首 token 时，推进阶段时间线（带最小节奏）
            now = time.monotonic()
            if stage_idx < len(_STAGES) and now - last_stage >= STAGE_MIN_GAP:
                key, label, prog, _dur = _STAGES[stage_idx]
                yield _sse("stage", {"key": key, "label": label, "progress": prog})
                stage_idx += 1
                last_stage = now
                if now - last_filler > 1.8 and filler_idx < len(fillers):
                    yield _sse("notice", {"text": fillers[filler_idx]})
                    filler_idx += 1
                    last_filler = now

            stages_done = stage_idx >= len(_STAGES)

            # 从队列取 LLM 产出，带短超时以便继续推进时间线 / 心跳
            try:
                kind, payload = await asyncio.wait_for(queue.get(), timeout=0.4)
            except asyncio.TimeoutError:
                if not first_token_seen and stages_done:
                    yield _sse("heartbeat", {"elapsed_ms": int((time.monotonic() - t0) * 1000)})
                continue

            if kind == "token":
                # 阶段还没播完就先缓冲，避免"还没显示思考就开始作答"
                if not stages_done and not first_token_seen:
                    pending_tokens.append(payload)
                    continue
                if not first_token_seen:
                    first_token_seen = True
                    yield _sse("stage", {"key": "answer", "label": "回传讯号已捕获，开始解码…", "progress": 1.0})
                    for p in pending_tokens:
                        yield _sse("token", {"text": p})
                    pending_tokens.clear()
                yield _sse("token", {"text": payload})
            elif kind == "error":
                yield _sse("error", {"message": payload})
            elif kind == "__done__":
                # 收尾：把可能还缓冲着的 token 放出来
                if pending_tokens and not first_token_seen:
                    yield _sse("stage", {"key": "answer", "label": "回传讯号已捕获，开始解码…", "progress": 1.0})
                    for p in pending_tokens:
                        yield _sse("token", {"text": p})
                    pending_tokens.clear()
                break
    finally:
        if not task.done():
            task.cancel()

    yield _sse("done", {"elapsed_ms": int((time.monotonic() - t0) * 1000)})
