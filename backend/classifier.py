"""轻量问题分类器：无需 LLM，纯规则启发式。

职责：
1. 根据用户问题，预测答案的"形状"（code / list / compare / explain / general），
   供前端渲染预测性骨架（方案 B）。
2. 提供与问题类型相关的"等待垫场"小知识/提示（方案 D），明确标注为垫场，绝不冒充答案。

设计取舍：用规则而非再调一次 LLM——零额外延迟、零额外成本，
代价是分类较粗；猜错时前端会平滑回退到通用骨架，可接受。
"""
from __future__ import annotations

import re

# 关键词 -> 形状
_CODE_KW = ["代码", "function", "函数", "报错", "bug", "调试", "实现", "写一个", "写个", "写段",
            "code", "脚本", "正则", "sql", "api", "编译", "class", "def ", "算法",
            "排序", "快排", "冒泡", "递归", "遍历", "用python", "用 python", "用java", "用c++"]
_LIST_KW = ["列出", "有哪些", "几种", "几点", "步骤", "清单", "罗列", "list", "枚举", "总结一下"]
_COMPARE_KW = ["对比", "区别", "比较", "vs", "差异", "哪个好", "优缺点", "和", "与"]
_EXPLAIN_KW = ["为什么", "原理", "解释", "什么是", "如何理解", "怎么", "why", "how", "原因"]


def _hit(text: str, kws: list[str]) -> bool:
    t = text.lower()
    return any(k.lower() in t for k in kws)


def classify(question: str) -> str:
    """返回答案形状：code / list / compare / explain / general。"""
    q = question.strip()
    if _hit(q, _CODE_KW) or re.search(r"```|\bdef\b|\bclass\b", q):
        return "code"
    if _hit(q, _COMPARE_KW) and ("区别" in q or "对比" in q or "vs" in q.lower() or "比较" in q):
        return "compare"
    if _hit(q, _LIST_KW):
        return "list"
    if _hit(q, _EXPLAIN_KW):
        return "explain"
    return "general"


# 每种形状的骨架块结构（前端据此预渲染占位）
_SKELETON_BLOCKS = {
    "code":    ["paragraph", "code", "paragraph"],
    "list":    ["paragraph", "list", "list", "list"],
    "compare": ["paragraph", "table", "paragraph"],
    "explain": ["paragraph", "paragraph", "paragraph"],
    "general": ["paragraph", "paragraph"],
}


def skeleton_for(shape: str) -> list[str]:
    return _SKELETON_BLOCKS.get(shape, _SKELETON_BLOCKS["general"])


# 等待垫场内容（方案 D / v2.0「飞行途中遥测片段」）——
# 明确是"垫场/背景噪声"，前端会加 [垫场] 标注，绝不冒充回传讯号正文。
# 文案统一为深空讯号世界观；不编造不存在的物理事实。
_FILLERS = {
    "code": [
        "💫 [垫场] 光在真空中每秒约 30 万公里——你的讯号正以这个上限跨越深空。",
        "🛰️ [垫场] 远端正在把逻辑封装成可逐块解码的结构化回波。",
        "🧩 [垫场] 复杂指令会被拆成可读的小段，随回传讯号依次落地。",
    ],
    "list": [
        "💫 [垫场] 高密度讯号通常先传最关键的几个要点，再补全细节。",
        "📡 [垫场] 远端正在按优先级编排要点的回传顺序…",
    ],
    "compare": [
        "💫 [垫场] 跨文明的「对比」，核心是「在何种场景下谁更合适」。",
        "⚖️ [垫场] 远端正从多个维度整理两者差异，准备回传…",
    ],
    "explain": [
        "💫 [垫场] 更高等的文明往往先理解提问者的意图，再组织回应。",
        "🔭 [垫场] 复杂概念正被拆解成可沿讯号链传输的清晰脉络…",
    ],
    "general": [
        "💫 [垫场] 你的问题正以讯息形式穿越这段以光年计的距离。",
        "📶 [垫场] 深空背景噪声轻微起伏，链路仍然稳定。",
    ],
}


def fillers_for(shape: str) -> list[str]:
    return _FILLERS.get(shape, _FILLERS["general"])
