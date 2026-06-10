/* ============================================================
 * 深空讯号 · Deep Space Signal — 前端逻辑 (v2.0)
 *
 * 职责：
 *  - 多条讯号并行在途（每条独立 AbortController + ctx + typer）
 *  - 外星联络员 faceState 状态机（聚合所有在途讯号，取最活跃）
 *  - SSE 解析（事件协议与 v1.0 兼容）+ 飞行阶段时间线 / 回波骨架 /
 *    遥测垫场 / 链路心跳 / 平滑解码吐字 / 流式 markdown
 *  - 每条 IN 条目独立中断；顶栏链路状态指示
 *
 * 诚实原则：飞行/解码是体验层叙事；遥测片段明确标注 [垫场]，不冒充正文。
 * ============================================================ */
"use strict";

const $ = (s) => document.querySelector(s);
const streamEl = $("#stream");
const input = $("#input");
const sendBtn = $("#send");
const stopAllBtn = $("#stop-all");
const welcome = $("#welcome");
const operator = $("#operator");
const faceLabel = $("#face-label");
const linkStatus = $("#link-status");

/* history：仅累积「已完成」的 user+assistant，按发射顺序保持上下文一致。
 * 并行未完成的请求不写入 history（避免上下文相互污染）——
 * 每条请求发射时携带「当时已完成历史 + 本条 user」的快照。 */
const history = [];

// 在途讯号表：signalId -> { face, controller }
const inflight = new Map();
let signalSeq = 0;

const STAGE_ORDER = ["understand", "plan", "compose", "answer"];
const STAGE_ICON = { understand: "📡", plan: "🛰️", compose: "📦", answer: "📥" };

/* faceState 优先级（高 -> 低）：聚合多条讯号时取最活跃 */
const FACE_PRIORITY = ["distressed", "receiving", "waiting", "transmitting", "listening", "idle"];
const FACE_LABEL = {
  idle: "静默监听",
  listening: "讯号写入中…",
  transmitting: "讯号上行中…",
  waiting: "等待回传…",
  receiving: "解码回传讯号…",
  expressing: "讯号已完整接收",
  distressed: "链路异常 / 接收中断",
};

let typingFace = false; // 用户正在输入 → listening

/* ---------- 工具 ---------- */
function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
}
function scrollDown() { streamEl.parentElement.scrollTop = streamEl.parentElement.scrollHeight; }
function hideWelcome() { if (welcome && !welcome.classList.contains("hide")) welcome.classList.add("hide"); }
function nowStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/* ---------- faceState 聚合 ---------- */
function setFaceState(state, shape) {
  operator.dataset.face = state;
  faceLabel.textContent = FACE_LABEL[state] || "静默监听";
  operator.classList.remove("shape-code", "shape-list");
  if (shape === "code") operator.classList.add("shape-code");
  else if (shape === "list") operator.classList.add("shape-list");
}
// 汇总所有在途讯号的 face，取优先级最高者；无在途时看是否在输入
function refreshFace() {
  if (inflight.size === 0) {
    setFaceState(typingFace ? "listening" : "idle");
    return;
  }
  let best = "idle", bestRank = FACE_PRIORITY.length;
  for (const sig of inflight.values()) {
    const r = FACE_PRIORITY.indexOf(sig.face);
    if (r !== -1 && r < bestRank) { bestRank = r; best = sig.face; }
  }
  setFaceState(best);
}
// expressing 是短暂收尾态：done 后闪现一下再回到聚合
function flashExpressing(shape) {
  setFaceState("expressing", shape);
  setTimeout(refreshFace, 1100);
}

/* ---------- 链路状态指示器 ---------- */
function refreshLink() {
  linkStatus.classList.remove("active", "error");
  const t = linkStatus.querySelector(".ls-text");
  if (inflight.size > 0) {
    linkStatus.classList.add("active");
    t.textContent = `链路活跃 · ${inflight.size} 条在途`;
  } else {
    t.textContent = "链路待命";
  }
}

/* ============================================================
 * 极简 markdown 渲染（沿用 v1.0，含未闭合代码块特殊处理）
 * ============================================================ */
function renderMarkdown(text) {
  let src = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  src = src.replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) =>
    `\u0000PRE\u0000${code.replace(/\n$/, "")}\u0000/PRE\u0000`);
  src = src.replace(/```(\w*)\n?([\s\S]*)$/, (_, lang, code) =>
    `\u0000PRE\u0000${code}\u0000/PRE\u0000`);

  let html = src
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/^### (.*)$/gm, "<h3>$1</h3>")
    .replace(/^## (.*)$/gm, "<h2>$1</h2>")
    .replace(/^# (.*)$/gm, "<h2>$1</h2>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

  html = html.replace(/^---+\s*$/gm, "\u0000HR\u0000");

  html = html.replace(/(?:^[ \t]*[-*] .*(?:\n|$))+/gm, (block) => {
    const items = block.trim().split("\n")
      .map((l) => l.replace(/^[ \t]*[-*] /, "").trim())
      .map((c) => `<li>${c}</li>`).join("");
    return `<ul>${items}</ul>`;
  });
  html = html.replace(/(?:^[ \t]*\d+\. .*(?:\n|$))+/gm, (block) => {
    const items = block.trim().split("\n")
      .map((l) => l.replace(/^[ \t]*\d+\. /, "").trim())
      .map((c) => `<li>${c}</li>`).join("");
    return `<ol>${items}</ol>`;
  });

  html = html.replace(/(?:^&gt; ?.*(?:\n|$))+/gm, (block) => {
    const inner = block.trim().split("\n")
      .map((l) => l.replace(/^&gt; ?/, "")).join("\n");
    return `<blockquote>${inner}</blockquote>`;
  });

  html = html.replace(/\n/g, "<br>");
  html = html.replace(/<br>(\s*<(?:ul|ol|blockquote|h2|h3|pre))/g, "$1")
             .replace(/(<\/(?:ul|ol|blockquote|h2|h3|pre)>)\s*<br>/g, "$1");
  html = html.replace(/\u0000PRE\u0000([\s\S]*?)\u0000\/PRE\u0000/g, (_, code) =>
    `<pre><code>${code.replace(/<br>/g, "\n")}</code></pre>`);
  html = html.replace(/(?:<br>)?\u0000HR\u0000(?:<br>)?/g, "<hr>");
  return html;
}

/* ---------- 平滑解码吐字（方案 C，沿用） ---------- */
function makeTyper(ctx) {
  let buffer = "", rendered = "", timer = null, finished = false;
  function tick() {
    if (buffer.length > 0) {
      const step = Math.max(1, Math.ceil(buffer.length / 18));
      rendered += buffer.slice(0, step);
      buffer = buffer.slice(step);
      ctx.answerEl.innerHTML = renderMarkdown(rendered) + '<span class="cursor"></span>';
      scrollDown();
    }
    if (finished && buffer.length === 0) {
      ctx.answerEl.innerHTML = renderMarkdown(rendered);
      clearInterval(timer); timer = null;
    }
  }
  return {
    push(text) { buffer += text; if (!timer) timer = setInterval(tick, 28); },
    finish() { finished = true; if (!timer) tick(); },
    fullText() { return rendered + buffer; },
  };
}

/* ============================================================
 * 讯号条目 UI（传输日志风格，非气泡）
 * ============================================================ */
// OUT：用户发出的讯号包
function addOutSignal(text) {
  const sig = el("div", "signal out");
  const head = el("div", "sig-head");
  head.append(
    el("span", "sig-badge", "已发射"),
    el("span", "sig-time", nowStamp()),
    el("span", "sig-arrow", "↑ OUT"),
  );
  const body = el("div", "out-body", renderMarkdown(text));
  sig.append(head, body);
  streamEl.append(sig); scrollDown();
  return sig;
}

// IN：回传讯号占位 → 飞行 → 解码 → 接收
function addInSignal(signalId) {
  const sig = el("div", "signal in");
  const head = el("div", "sig-head");
  const arrow = el("span", "sig-arrow", "↓ IN");
  const time = el("span", "sig-time", nowStamp());
  const badge = el("span", "sig-badge flying", "飞行中…");
  const abort = el("button", "sig-abort", "中断接收");
  abort.dataset.sid = signalId;
  head.append(arrow, time, badge, abort);

  const body = el("div", "in-body");
  const flight = el("div", "flight");

  // 飞行阶段时间线
  const timeline = el("div", "timeline");
  const stageEls = {};
  STAGE_ORDER.forEach((k) => {
    const s = el("div", "stage"); s.dataset.key = k;
    s.append(el("div", "ic", STAGE_ICON[k] || ""), el("span", null, "待命…"));
    stageEls[k] = s; timeline.append(s);
  });
  const prog = el("div", "progress"); const progBar = el("i"); prog.append(progBar);
  const progLabel = el("div", "progress-label", "讯号已离站 0%");
  flight.append(timeline, prog, progLabel);
  body.append(flight);
  sig.append(head, body);
  streamEl.append(sig); scrollDown();

  return { sig, head, badge, body, flight, timeline, stageEls, progBar, progLabel,
           skeletonBox: null, noticeBox: null, heartbeatEl: null, answerEl: null };
}

function setBadge(ctx, cls, text) {
  ctx.badge.className = "sig-badge " + cls;
  ctx.badge.textContent = text;
}

/* 飞行阶段（方案 A，深空文案） */
function updateStage(ctx, key, label, progress) {
  let passed = true;
  STAGE_ORDER.forEach((k) => {
    const s = ctx.stageEls[k];
    if (!s) return;
    if (k === key) {
      s.classList.add("active"); s.classList.remove("done");
      s.querySelector("span").textContent = label; passed = false;
      s.querySelector(".ic").textContent = STAGE_ICON[k];
    } else if (passed) {
      s.classList.add("done"); s.classList.remove("active");
      s.querySelector(".ic").textContent = "✓";
    }
  });
  const pct = Math.round((progress || 0) * 100);
  ctx.progBar.style.width = pct + "%";
  ctx.progLabel.textContent = pct >= 100 ? "已抵达 · 准备解码" : `已行进 ${pct}%`;
  scrollDown();
}

/* 回波轮廓骨架（方案 B） */
function showSkeleton(ctx, blocks) {
  const box = el("div", "skeleton");
  blocks.forEach((b, i) => {
    const sk = el("div", `sk ${b}`);
    if (b === "paragraph" && i === blocks.length - 1) sk.classList.add("short");
    box.append(sk);
  });
  ctx.skeletonBox = box; ctx.flight.append(box); scrollDown();
}

/* 遥测片段（方案 D，垫场） */
function showNotice(ctx, text) {
  if (!ctx.noticeBox) { ctx.noticeBox = el("div", "notice"); ctx.flight.append(ctx.noticeBox); }
  // 后端文案已含 [垫场]；这里再补一个等宽小标签做强标注
  ctx.noticeBox.innerHTML = `<span class="lbl">遥测</span>${text}`;
  scrollDown();
}

/* 链路心跳（方案 E） */
function showHeartbeat(ctx, ms) {
  if (!ctx.heartbeatEl) {
    ctx.heartbeatEl = el("div", "heartbeat");
    ctx.heartbeatEl.append(el("span", "bt"), el("span", "txt"));
    ctx.flight.append(ctx.heartbeatEl);
  }
  ctx.heartbeatEl.querySelector(".txt").textContent =
    `链路稳定，讯号仍在途… 已在途 ${(ms / 1000).toFixed(1)}s`;
}

/* 进入解码：收起飞行层，准备填字 */
function beginDecode(ctx) {
  if (ctx.answerEl) return;
  ctx.flight.style.display = "none";
  setBadge(ctx, "decoding", "解码中");
  ctx.answerEl = el("div", "answer");
  ctx.body.append(ctx.answerEl);
}

/* ============================================================
 * 发射讯号（多路并行核心）
 * ============================================================ */
function emit(question) {
  if (!question.trim()) return;
  hideWelcome();

  const signalId = ++signalSeq;
  // 快照：当前已完成历史（含 system 由后端注入）+ 本条 user
  const snapshot = [...history, { role: "user", content: question }];

  addOutSignal(question);
  const ctx = addInSignal(signalId);
  const typer = makeTyper(ctx);
  const controller = new AbortController();

  const sig = { face: "transmitting", controller };
  inflight.set(signalId, sig);
  refreshFace(); refreshLink();

  let firstToken = false;
  let lastShape = null;
  let aborted = false;

  // 标记该条目为「已中断」终态：收起飞行层、置丢失徽章、面部 distressed
  function markAborted() {
    if (ctx.sig.dataset.terminal) return;
    ctx.sig.dataset.terminal = "abort";
    beginDecode(ctx);
    if (!typer.fullText())
      ctx.answerEl.innerHTML = `<span style="color:var(--danger)">接收中断 · 讯号已丢弃</span>`;
    setBadge(ctx, "lost", "接收中断");
    sig.face = "distressed"; refreshFace();
    setTimeout(refreshFace, 1200); // 错位脸短暂后回到聚合
  }
  // 中断按钮：立即给出终态反馈，再 abort 底层请求（避免依赖 read 的 reject 时机）
  ctx.head.querySelector(".sig-abort").addEventListener("click", () => {
    if (ctx.sig.dataset.terminal) return;
    aborted = true;
    markAborted();
    try { controller.abort(); } catch (_) {}
  });

  (async () => {
    try {
      const resp = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: snapshot }),
        signal: controller.signal,
      });
      if (!resp.ok) throw new Error("HTTP " + resp.status);

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done || aborted) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split("\n\n");
        buf = parts.pop();
        for (const part of parts) {
          const ev = parseEvent(part);
          if (!ev) continue;
          switch (ev.event) {
            case "skeleton":
              lastShape = ev.data.shape || null;
              showSkeleton(ctx, ev.data.blocks || []);
              break;
            case "stage":
              if (ev.data.key === "answer") { beginDecode(ctx); }
              else { sig.face = "waiting"; refreshFace(); updateStage(ctx, ev.data.key, ev.data.label, ev.data.progress); }
              break;
            case "notice": showNotice(ctx, ev.data.text); break;
            case "heartbeat": showHeartbeat(ctx, ev.data.elapsed_ms); break;
            case "token":
              if (!firstToken) { firstToken = true; sig.face = "receiving"; refreshFace(); }
              beginDecode(ctx); typer.push(ev.data.text);
              break;
            case "error":
              beginDecode(ctx);
              ctx.answerEl.innerHTML = `<span style="color:var(--danger)">讯号丢失：${ev.data.message}</span>`;
              setBadge(ctx, "lost", "讯号丢失");
              sig.face = "distressed"; refreshFace();
              break;
            case "done": typer.finish(); break;
          }
        }
      }
      // 正常结束
      typer.finish();
      if (aborted || ctx.sig.dataset.terminal) return; // 已被中断，保持中断终态
      ctx.sig.dataset.terminal = "done";
      const finalText = typer.fullText();
      if (finalText) history.push({ role: "user", content: question }, { role: "assistant", content: finalText });
      const ab = ctx.head.querySelector(".sig-abort"); if (ab) ab.remove(); // 终态移除中断按钮
      setBadge(ctx, "received", "已接收");
      flashExpressing(lastShape);
    } catch (e) {
      typer.finish();
      if (e.name === "AbortError" || aborted) {
        markAborted();
      } else if (!ctx.sig.dataset.terminal) {
        ctx.sig.dataset.terminal = "error";
        beginDecode(ctx);
        ctx.answerEl.innerHTML = `<span style="color:var(--danger)">链路异常：${e.message}</span>`;
        setBadge(ctx, "lost", "链路异常");
        sig.face = "distressed"; refreshFace();
      }
    } finally {
      inflight.delete(signalId);
      refreshFace(); refreshLink();
      stopAllBtn.hidden = inflight.size === 0;
    }
  })();

  stopAllBtn.hidden = false;
}

/* SSE 单事件解析 */
function parseEvent(raw) {
  let event = "message", data = "";
  raw.split("\n").forEach((line) => {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data += line.slice(5).trim();
  });
  if (!data) return null;
  try { return { event, data: JSON.parse(data) }; } catch { return null; }
}

/* ---------- 事件绑定 ---------- */
sendBtn.addEventListener("click", () => {
  const q = input.value; input.value = ""; autoresize();
  typingFace = false;
  emit(q);
});
stopAllBtn.addEventListener("click", () => {
  for (const sig of inflight.values()) sig.controller.abort();
});
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendBtn.click(); }
});
input.addEventListener("input", () => {
  autoresize();
  const has = input.value.trim().length > 0;
  if (has !== typingFace) { typingFace = has; refreshFace(); }
});
function autoresize() { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 140) + "px"; }
document.querySelectorAll(".chip").forEach((c) =>
  c.addEventListener("click", () => emit(c.dataset.q)));

// 初始
refreshFace();
