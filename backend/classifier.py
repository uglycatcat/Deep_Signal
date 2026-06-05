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


# 等待垫场内容（方案 D）—— 明确是"垫场小知识"，前端会标注，不冒充答案
_FILLERS = {
    "code": [
        "💡 小贴士：好代码先讲清「为什么」，再给「怎么做」。",
        "⌨️ 正在为你组织代码结构与边界条件…",
        "🧩 复杂逻辑会被拆成可读的小块呈现。",
    ],
    "list": [
        "💡 小贴士：清单类答案，建议先抓最关键的 2~3 条。",
        "📑 正在梳理要点的优先级与逻辑顺序…",
    ],
    "compare": [
        "💡 小贴士：对比的关键是「在什么场景下，谁更合适」。",
        "⚖️ 正在从多个维度整理两者的差异…",
    ],
    "explain": [
        "💡 小贴士：理解原理，比记住结论更耐用。",
        "🔍 正在把复杂概念拆解成易懂的脉络…",
    ],
    "general": [
        "💡 正在理解你的问题并组织最相关的回答…",
        "🧠 好的回答值得多想一会儿。",
    ],
}


def fillers_for(shape: str) -> list[str]:
    return _FILLERS.get(shape, _FILLERS["general"])
