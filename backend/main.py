"""FastAPI 入口：静态前端 + /api/chat SSE 流式问答。"""
from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import orchestrator

_FRONTEND = Path(__file__).resolve().parent.parent / "frontend"

app = FastAPI(title="Anti-Boring-Loading")


class Message(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    messages: list[Message]


@app.post("/api/chat")
async def chat(req: ChatRequest):
    messages = [{"role": m.role, "content": m.content} for m in req.messages]

    async def event_stream():
        async for chunk in orchestrator.run_chat(messages):
            yield chunk

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",  # 关闭反代缓冲，确保实时下发
        },
    )


@app.get("/")
async def index():
    return FileResponse(_FRONTEND / "index.html")


# 其余静态资源（style.css / app.js）
app.mount("/static", StaticFiles(directory=str(_FRONTEND)), name="static")
