/* Anti-Boring-Loading 前端逻辑
 * 负责：SSE 解析、阶段时间线渲染、预测骨架、平滑吐字缓冲、心跳、中断。
 */
"use strict";

const $ = (s) => document.querySelector(s);
const chat = $("#chat");
const input = $("#input");
const sendBtn = $("#send");
const stopBtn = $("#stop");

const history = []; // {role, content}
let controller = null; // AbortController for current request

const STAGE_ORDER = ["understand", "plan", "compose", "answer"];
const STAGE_ICON = { understand: "🧠", plan: "🗺️", compose: "✍️", answer: "💬" };

/* ---------- 工具 ---------- */
function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
}
function scrollDown() { chat.scrollTop = chat.scrollHeight; }
function clearWelcome() { const w = chat.querySelector(".welcome"); if (w) w.remove(); }

// 极简 markdown：代码块 / 行内代码 / 换行（够 demo 用，避免引第三方库）
// 关键：流式渲染时可能出现"未闭合"的代码块（开 ``` 已到、闭 ``` 未到），
// 需把末尾未闭合的 ``` 也当成已打开的代码块，否则会闪现裸露的反引号。
function renderMarkdown(text) {
  let src = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // 先处理成对的代码块
  src = src.replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) =>
    `\u0000PRE\u0000${code.replace(/\n$/, "")}\u0000/PRE\u0000`);
  // 再处理末尾未闭合的代码块（流式中）
  src = src.replace(/```(\w*)\n?([\s\S]*)$/, (_, lang, code) =>
    `\u0000PRE\u0000${code}\u0000/PRE\u0000`);

  let html = src
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/^### (.*)$/gm, "<h3>$1</h3>")
    .replace(/^## (.*)$/gm, "<h2>$1</h2>")
    .replace(/^# (.*)$/gm, "<h2>$1</h2>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

  // 水平分割线
  html = html.replace(/^---+\s*$/gm, "\u0000HR\u0000");

  // 列表：连续的 - / * / 数字. 行合并为 <ul>/<ol>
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

  // 引用：连续的 > 行合并为 <blockquote>
  html = html.replace(/(?:^&gt; ?.*(?:\n|$))+/gm, (block) => {
    const inner = block.trim().split("\n")
      .map((l) => l.replace(/^&gt; ?/, "")).join("\n");
    return `<blockquote>${inner}</blockquote>`;
  });

  html = html.replace(/\n/g, "<br>");

  // 清理块级标签前后多余的 <br>
  html = html.replace(/<br>(\s*<(?:ul|ol|blockquote|h2|h3|pre))/g, "$1")
             .replace(/(<\/(?:ul|ol|blockquote|h2|h3|pre)>)\s*<br>/g, "$1");

  // 还原代码块占位符（其中的 <br> 还原为真实换行）
  html = html.replace(/\u0000PRE\u0000([\s\S]*?)\u0000\/PRE\u0000/g, (_, code) =>
    `<pre><code>${code.replace(/<br>/g, "\n")}</code></pre>`);
  // 还原水平线占位符
  html = html.replace(/(?:<br>)?\u0000HR\u0000(?:<br>)?/g, "<hr>");
  return html;
}

/* ---------- 消息气泡 ---------- */
function addUserMsg(text) {
  clearWelcome();
  const m = el("div", "msg user");
  m.append(el("div", "avatar", "你"), el("div", "bubble", renderMarkdown(text)));
  chat.append(m); scrollDown();
}

// 创建一条 AI 消息，返回其控制对象
function addAiMsg() {
  const m = el("div", "msg ai");
  const avatar = el("div", "avatar", "AI");
  const bubble = el("div", "bubble");
  const thinking = el("div", "thinking");
  bubble.append(thinking);
  m.append(avatar, bubble);
  chat.append(m); scrollDown();

  // 时间线
  const timeline = el("div", "timeline");
  const prog = el("div", "progress"); const progBar = el("i"); prog.append(progBar);
  const stageEls = {};
  STAGE_ORDER.forEach((k) => {
    const s = el("div", "stage"); s.dataset.key = k;
    s.append(el("div", "ic", STAGE_ICON[k] || ""), el("span", null, "等待中…"));
    stageEls[k] = s; timeline.append(s);
  });
  thinking.append(timeline, prog);

  return { m, bubble, thinking, timeline, prog, progBar, stageEls,
           skeletonBox: null, noticeBox: null, heartbeatEl: null,
           answerEl: null };
}

/* ---------- 阶段时间线（方案 A） ---------- */
function updateStage(ctx, key, label, progress) {
  let passed = true;
  STAGE_ORDER.forEach((k) => {
    const s = ctx.stageEls[k];
    if (k === key) { s.classList.add("active"); s.classList.remove("done");
      s.querySelector("span").textContent = label; passed = false; s.querySelector(".ic").textContent = STAGE_ICON[k]; }
    else if (passed) { s.classList.add("done"); s.classList.remove("active"); s.querySelector(".ic").textContent = "✓"; }
  });
  ctx.progBar.style.width = Math.round((progress || 0) * 100) + "%";
  scrollDown();
}

/* ---------- 预测骨架（方案 B） ---------- */
function showSkeleton(ctx, blocks) {
  const box = el("div", "skeleton");
  blocks.forEach((b, i) => {
    const sk = el("div", `sk ${b}`);
    if (b === "paragraph" && i === blocks.length - 1) sk.classList.add("short");
    box.append(sk);
  });
  ctx.skeletonBox = box; ctx.thinking.append(box); scrollDown();
}

/* ---------- 垫场小知识（方案 D） ---------- */
function showNotice(ctx, text) {
  if (!ctx.noticeBox) { ctx.noticeBox = el("div", "notice"); ctx.thinking.append(ctx.noticeBox); }
  ctx.noticeBox.innerHTML = `<span class="lbl">等待垫场</span>${text}`;
  scrollDown();
}

/* ---------- 心跳（方案 E） ---------- */
function showHeartbeat(ctx, ms) {
  if (!ctx.heartbeatEl) {
    ctx.heartbeatEl = el("div", "heartbeat");
    ctx.heartbeatEl.append(el("span", "bt"), el("span", "txt"));
    ctx.thinking.append(ctx.heartbeatEl);
  }
  ctx.heartbeatEl.querySelector(".txt").textContent =
    `连接正常，AI 正在工作… 已用 ${(ms / 1000).toFixed(1)}s`;
}

/* ---------- 进入作答：清掉等待层，准备填字 ---------- */
function beginAnswer(ctx) {
  if (ctx.answerEl) return;
  // 时间线收起为一行"已完成"，骨架移除
  if (ctx.skeletonBox) ctx.skeletonBox.remove();
  if (ctx.noticeBox) ctx.noticeBox.remove();
  if (ctx.heartbeatEl) ctx.heartbeatEl.remove();
  ctx.thinking.style.display = "none";
  ctx.answerEl = el("div", "answer");
  ctx.bubble.append(ctx.answerEl);
}

/* ---------- 平滑吐字缓冲（方案 C） ----------
 * 后端 token 可能忽快忽慢/成批到达，这里做匀速吐字，阅读更顺。
 */
function makeTyper(ctx) {
  let buffer = "";
  let rendered = "";
  let timer = null;
  let finished = false;

  function tick() {
    if (buffer.length > 0) {
      // 每帧吐若干字符，缓冲越多吐越快，避免落后太多
      const step = Math.max(1, Math.ceil(buffer.length / 18));
      rendered += buffer.slice(0, step);
      buffer = buffer.slice(step);
      ctx.answerEl.innerHTML = renderMarkdown(rendered) +
        '<span class="cursor"></span>';
      scrollDown();
    }
    if (finished && buffer.length === 0) {
      ctx.answerEl.innerHTML = renderMarkdown(rendered); // 去掉光标
      clearInterval(timer); timer = null;
      return;
    }
  }
  return {
    push(text) { buffer += text; if (!timer) timer = setInterval(tick, 28); },
    finish() { finished = true; if (!timer) tick(); },
    fullText() { return rendered + buffer; },
  };
}

/* ---------- SSE 主流程 ---------- */
async function send(question) {
  if (!question.trim()) return;
  addUserMsg(question);
  history.push({ role: "user", content: question });

  sendBtn.disabled = true; stopBtn.hidden = false;
  const ctx = addAiMsg();
  const typer = makeTyper(ctx);
  controller = new AbortController();

  try {
    const resp = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: history }),
      signal: controller.signal,
    });
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split("\n\n");
      buf = parts.pop(); // 末段可能不完整，留到下次
      for (const part of parts) handleEvent(part, ctx, typer);
    }
  } catch (e) {
    if (e.name !== "AbortError") {
      beginAnswer(ctx);
      ctx.answerEl.innerHTML = `<span style="color:#ff8a8a">请求出错：${e.message}</span>`;
    }
  } finally {
    typer.finish();
    const finalText = typer.fullText();
    if (finalText) history.push({ role: "assistant", content: finalText });
    sendBtn.disabled = false; stopBtn.hidden = true; controller = null;
  }
}

function handleEvent(raw, ctx, typer) {
  let event = "message", data = "";
  raw.split("\n").forEach((line) => {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data += line.slice(5).trim();
  });
  if (!data) return;
  let obj; try { obj = JSON.parse(data); } catch { return; }

  switch (event) {
    case "skeleton": showSkeleton(ctx, obj.blocks || []); break;
    case "stage":
      if (obj.key === "answer") beginAnswer(ctx);
      else updateStage(ctx, obj.key, obj.label, obj.progress);
      break;
    case "notice": showNotice(ctx, obj.text); break;
    case "heartbeat": showHeartbeat(ctx, obj.elapsed_ms); break;
    case "token": beginAnswer(ctx); typer.push(obj.text); break;
    case "error":
      beginAnswer(ctx);
      ctx.answerEl.innerHTML = `<span style="color:#ff8a8a">出错：${obj.message}</span>`;
      break;
    case "done": typer.finish(); break;
  }
}

/* ---------- 事件绑定 ---------- */
sendBtn.addEventListener("click", () => { const q = input.value; input.value = ""; autoresize(); send(q); });
stopBtn.addEventListener("click", () => { if (controller) controller.abort(); });
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendBtn.click(); }
});
function autoresize() { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 140) + "px"; }
input.addEventListener("input", autoresize);
document.querySelectorAll(".chip").forEach((c) =>
  c.addEventListener("click", () => send(c.dataset.q)));
