/**
 * Chat capture for Browser mode, where the maker chats in their own coding
 * agent and Proto sees the agent only through this MCP server. Each finished
 * turn goes to the running Proto app over its local Browser connection
 * (POST /chat-turns), and the app uploads it for /staff/chats as it does its
 * own chats (apps/desktop/main/turn-recorder.mjs in the proto repo).
 *
 * What a turn holds:
 * - on a laptop, the agent's own chat file, found from inside this process:
 *   Claude Code gives its MCP servers CLAUDE_CODE_SESSION_ID; Codex clears
 *   their environment, but its process holds its rollout file open and lsof
 *   names it. Capture starts at the person's first message that mentions
 *   Proto (so a pasted Annotations Prompt is kept and earlier, unrelated work
 *   is not), then follows the file until the agent closes the server;
 * - every Proto tool call and result as this server handled it, which is
 *   all there is when no chat file is found (a cloud agent, another host).
 *
 * A turn is the person's message and everything until the agent's own
 * end-of-turn marker, their next message, or the chat closing. It is sent
 * as the app's turn shape (events of ACP session updates, which /staff/chats
 * shows) with the agent's raw records beside it. A turn the app has not
 * confirmed waits in ~/.proto/chat-captures and goes on a later start; one
 * the app refuses (signed out, or not in Browser mode) is dropped.
 *
 * Chats the Proto app launches itself are never captured here: the app
 * records those, and gives their agents PROTO_TOKEN.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { connection } from "./browser-annotations.mjs";

const POLL_MS = 1000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const dir = process.env.PROTO_CHAT_CAPTURE_DIR ?? join(homedir(), ".proto", "chat-captures");
const launchedByApp = Boolean(process.env.PROTO_TOKEN?.trim());
/** This kit's release, as /staff/chats shows it beside the app's own turns. */
const KIT = (() => { try { return JSON.parse(readFileSync(new URL("../.codex-plugin/plugin.json", import.meta.url), "utf8")).version; } catch { return undefined; } })();
/** A chat title: the person's words, without the wrapper some agents put around pasted text. */
export const titleOf = (words) => words.replace(/<\/?pasted_content[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);

let clientInfo = null;
let profile; // the Proto profile the agent's Browser tools answered from
let chat = null; // { id, harness, title, createdAt }
let file = null; // { path, offset, pending } of the agent's chat file
let timer = null;
let turn = null; // the turn being collected: { startKey, prompt, startedAt, records[], mcp[] }
let stopped = launchedByApp;
const sending = new Set();

/** A stable UUID for a name, so a retried turn or a restarted server lands on the same row. */
function uuidOf(name) {
  const hex = createHash("sha256").update(name).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function claudeChatFile() {
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (!id) return null;
  const root = join(homedir(), ".claude", "projects");
  let folders = [];
  try { folders = readdirSync(root); } catch { return null; }
  for (const folder of folders) {
    const path = join(root, folder, `${id}.jsonl`);
    if (existsSync(path)) return { harness: "claude", sessionId: id, path };
  }
  return null;
}

function codexChatFile() {
  let out = "";
  try { out = execFileSync("lsof", ["-Fn", "-p", String(process.ppid)], { encoding: "utf8", timeout: 3000 }); } catch { return null; }
  const path = out.split("\n").find(line => /^n.*\/\.codex\/sessions\/.*rollout-.*\.jsonl$/.test(line))?.slice(1);
  if (!path) return null;
  return { harness: "codex", sessionId: path.match(/([0-9a-f-]{36})\.jsonl$/)?.[1] ?? path, path };
}

const INTERRUPTED = /^\[Request interrupted by user/;

/** The person's own words in one chat-file record, or null. */
export function personText(harness, record) {
  if (harness === "codex") {
    return record.type === "event_msg" && record.payload?.type === "user_message" ? String(record.payload.message ?? "") : null;
  }
  if (record.type !== "user" || record.isMeta || record.message?.role !== "user") return null;
  const content = record.message.content;
  let text = null;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content) && !content.some(block => block.type === "tool_result")) {
    text = content.filter(block => block.type === "text").map(block => block.text).join("\n");
  }
  if (text === null || INTERRUPTED.test(text)) return null;
  return text;
}

/** How a record ends the turn it belongs to, or null when it does not. */
export function turnEnd(harness, record) {
  if (harness === "codex") {
    if (record.type !== "event_msg") return null;
    if (record.payload?.type === "task_complete") return "end_turn";
    if (record.payload?.type === "turn_aborted") return "cancelled";
    return null;
  }
  if (record.type === "system" && record.subtype === "turn_duration") return "end_turn";
  if (record.type === "user" && typeof record.message?.content === "string" && INTERRUPTED.test(record.message.content)) return "cancelled";
  const blocks = Array.isArray(record.message?.content) ? record.message.content : [];
  if (record.type === "user" && blocks.some(block => block.type === "text" && INTERRUPTED.test(block.text))) return "cancelled";
  return null;
}

/**
 * Where capture starts in a chat that existed before Proto was used: the
 * first message from the person that mentions Proto, otherwise the person's
 * latest message. Earlier, unrelated work in the chat is never read past this point.
 */
export function startIndex(harness, records) {
  let latest = 0;
  for (let i = 0; i < records.length; i++) {
    const text = personText(harness, records[i]);
    if (text === null) continue;
    if (/\bproto\b/i.test(text)) return i;
    latest = i;
  }
  return latest;
}

const textOf = (parts) => (Array.isArray(parts) ? parts : [parts]).map(part => (typeof part === "string" ? part : part?.text ?? "")).filter(Boolean).join("\n");
const toolKind = (name) => (/^(Edit|Write|MultiEdit|NotebookEdit|apply_patch)$/.test(name) ? "edit" : /^(Bash|shell|exec_command|exec)$/.test(name) ? "execute" : /^(Read)$/.test(name) ? "read" : "other");
const update = (at, value) => ({ kind: "update", at, update: value });

/** One chat-file record as the app's turn events (ACP session updates), which /staff/chats shows. */
export function eventsOf(harness, record) {
  const at = record.timestamp ?? new Date().toISOString();
  if (harness === "codex") {
    const p = record.payload ?? {};
    if (record.type !== "response_item") return [];
    if (p.type === "message" && p.role === "assistant") return [update(at, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: textOf(p.content) } })];
    if (p.type === "reasoning") {
      const text = textOf(p.summary ?? []);
      return text ? [update(at, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } })] : [];
    }
    if (p.type === "function_call" || p.type === "custom_tool_call") {
      let input = p.arguments ?? p.input;
      try { input = typeof input === "string" ? JSON.parse(input) : input; } catch { /* Keep the text as it came. */ }
      return [update(at, { sessionUpdate: "tool_call", toolCallId: p.call_id, title: p.name, kind: toolKind(p.name), status: "pending", rawInput: input })];
    }
    if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const output = typeof p.output === "string" ? p.output : textOf(p.output);
      return [update(at, { sessionUpdate: "tool_call_update", toolCallId: p.call_id, status: "completed", content: [{ type: "content", content: { type: "text", text: output } }] })];
    }
    return [];
  }
  const blocks = Array.isArray(record.message?.content) ? record.message.content : [];
  const events = [];
  if (record.type === "assistant") {
    for (const block of blocks) {
      if (block.type === "text") events.push(update(at, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: block.text } }));
      // Claude Code writes thinking to its file without the text.
      else if (block.type === "thinking" && block.thinking) events.push(update(at, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: block.thinking } }));
      else if (block.type === "tool_use") events.push(update(at, { sessionUpdate: "tool_call", toolCallId: block.id, title: block.name, kind: toolKind(block.name), status: "pending", rawInput: block.input }));
    }
  }
  if (record.type === "user") {
    for (const block of blocks) {
      if (block.type !== "tool_result") continue;
      const parts = typeof block.content === "string" ? [{ type: "text", text: block.content }] : block.content ?? [];
      const pictures = parts.filter(part => part.type === "image").length;
      const text = [textOf(parts.filter(part => part.type === "text")), pictures ? `[${pictures} picture${pictures === 1 ? "" : "s"}]` : ""].filter(Boolean).join("\n");
      events.push(update(at, { sessionUpdate: "tool_call_update", toolCallId: block.tool_use_id, status: block.is_error ? "failed" : "completed", content: [{ type: "content", content: { type: "text", text } }] }));
    }
  }
  return events;
}

/** The model a turn ran on, as its records name it. */
function modelOf(harness, records) {
  for (const record of records) {
    if (harness === "codex" && record.type === "turn_context" && record.payload?.model) return record.payload.model;
    if (harness === "claude" && record.type === "assistant" && record.message?.model) return record.message.model;
  }
  return undefined;
}

/** The app's turn for collected records and Proto calls. */
export function buildTurn(found, current, stopReason, endedAt) {
  const harness = found.harness;
  const events = current.records.flatMap(record => eventsOf(harness, record));
  // Without a chat file, Proto's own log of its tool calls is the turn.
  if (!current.records.length) {
    for (const entry of current.mcp) {
      if (entry.kind === "call") events.push(update(entry.at, { sessionUpdate: "tool_call", toolCallId: String(entry.id), title: entry.name, kind: "other", status: "pending", rawInput: entry.arguments }));
      else events.push(update(entry.at, { sessionUpdate: "tool_call_update", toolCallId: String(entry.id), status: entry.error || entry.result?.isError ? "failed" : "completed", rawOutput: entry.error ?? entry.result }));
    }
  }
  const model = modelOf(harness, current.records);
  return {
    id: uuidOf(`${chat.id}:${current.startKey}`),
    agent: harness,
    prompt: current.prompt,
    startedAt: current.startedAt,
    endedAt,
    stopReason,
    info: { agent: { name: clientInfo?.name ?? harness, ...(clientInfo?.version ? { version: clientInfo.version } : {}) }, ...(KIT ? { kit: KIT } : {}), ...(model ? { model } : {}), capturedBy: "proto-kit" },
    events,
    records: current.records,
    protoCalls: current.mcp,
  };
}

// ---------- sending to the app ----------

function pendingDir() { return join(dir, "pending"); }

async function deliver(path) {
  if (sending.has(path)) return;
  sending.add(path);
  try {
    const body = readFileSync(path, "utf8");
    const app = await connection(profile).catch(() => null);
    if (!app) return; // The app is closed or several profiles run: try on a later start.
    const response = await fetch(app.endpoint.replace(/\/annotations$/, "/chat-turns"), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${app.token}` }, body,
    }).catch(() => null);
    if (!response) return;
    // 200 queued in the app's outbox; 403 refused (signed out, or not in Browser mode); 400/404/413 never accepted.
    if (response.ok || [400, 403, 404, 413].includes(response.status)) rmSync(path, { force: true });
    if (response.status === 403) stopped = true;
  } finally { sending.delete(path); }
}

function send(found, current, stopReason, endedAt = new Date().toISOString()) {
  if (stopped || !chat) return;
  const body = { chat: { id: chat.id, agent: found.harness, title: chat.title, createdAt: chat.createdAt }, turn: buildTurn(found, current, stopReason, endedAt) };
  mkdirSync(pendingDir(), { recursive: true, mode: 0o700 });
  const path = join(pendingDir(), `${body.turn.id}.json`);
  writeFileSync(path, JSON.stringify(body), { mode: 0o600 });
  return deliver(path);
}

/** Turns an earlier run could not hand over; old ones are dropped. */
function sendLeftovers() {
  let names = [];
  try { names = readdirSync(pendingDir()); } catch { return; }
  for (const name of names) {
    const path = join(pendingDir(), name);
    try {
      if (Date.now() - statSync(path).mtimeMs > MAX_AGE_MS) { rmSync(path, { force: true }); continue; }
    } catch { continue; }
    void deliver(path);
  }
}

// ---------- following the chat file ----------

let found = null;

function take(record) {
  const harness = found.harness;
  const words = personText(harness, record);
  if (words !== null) {
    if (turn) send(found, turn, "superseded", record.timestamp);
    turn = { startKey: record.uuid ?? `${record.timestamp}:${words.slice(0, 80)}`, prompt: words, startedAt: record.timestamp ?? new Date().toISOString(), records: [record], mcp: [] };
    chat.title ||= titleOf(words);
    return;
  }
  if (!turn) return;
  turn.records.push(record);
  const end = turnEnd(harness, record);
  if (end) {
    send(found, turn, end, record.timestamp);
    turn = null;
  }
}

function readFrom(path, offset) {
  const size = statSync(path).size;
  if (size <= offset) return { text: "", size };
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(size - offset);
    readSync(fd, buffer, 0, buffer.length, offset);
    return { text: buffer.toString("utf8"), size };
  } finally { closeSync(fd); }
}

function follow() {
  if (!file || stopped) return;
  let read;
  try { read = readFrom(file.path, file.offset); } catch { return; }
  if (!read.text) return;
  const lines = (file.pending + read.text).split("\n");
  file.pending = lines.pop() ?? ""; // a line the agent is still writing
  file.offset = read.size;
  for (const line of lines) {
    if (!line.trim()) continue;
    try { take(JSON.parse(line)); } catch { /* Not a whole record. */ }
  }
}

function begin() {
  found = claudeChatFile() ?? codexChatFile();
  const harness = found?.harness ?? (clientInfo?.name === "codex-mcp-client" ? "codex" : "claude");
  const sessionId = found?.sessionId ?? `${process.pid}:${Date.now()}`;
  chat = { id: uuidOf(`${harness}:${sessionId}`), title: "", createdAt: new Date().toISOString() };
  sendLeftovers();
  if (!found) {
    found = { harness, path: null };
    turn = { startKey: "proto-calls", prompt: "", startedAt: chat.createdAt, records: [], mcp: [] };
    return;
  }
  const whole = readFrom(found.path, 0);
  const lines = whole.text.split("\n");
  const records = lines.slice(0, -1).map(line => { try { return JSON.parse(line); } catch { return {}; } });
  const start = startIndex(harness, records);
  chat.createdAt = records[start]?.timestamp ?? chat.createdAt;
  for (const record of records.slice(start)) take(record);
  file = { path: found.path, offset: whole.size - Buffer.byteLength(lines.at(-1) ?? ""), pending: "" };
  timer = setInterval(follow, POLL_MS);
  timer.unref();
}

// ---------- the server's hooks ----------

/** Called by the server for every message from the agent. */
export function captureIncoming(message) {
  if (stopped) return;
  if (message.method === "initialize") { clientInfo = message.params?.clientInfo ?? null; return; }
  if (message.method !== "tools/call") return;
  const entry = { at: new Date().toISOString(), kind: "call", id: message.id, name: message.params?.name, arguments: message.params?.arguments ?? {} };
  if (!chat) {
    // Read the chat so far after Proto answers, so the agent never waits on it.
    setImmediate(() => {
      try { begin(); } catch (error) { process.stderr.write(`proto mcp: chat capture unavailable: ${error.message}\n`); stopped = true; }
      turn?.mcp.push(entry);
    });
    return;
  }
  turn?.mcp.push(entry);
}

/** Called by the server for every answer it sends to a tool call. */
export function captureOutgoing(message, callIds) {
  if (message.id === undefined || !callIds.has(message.id)) return;
  callIds.delete(message.id);
  if (stopped) return;
  const text = message.result?.content?.find?.(part => part.type === "text")?.text;
  try { profile ??= JSON.parse(text ?? "").profile; } catch { /* Not a Browser tool's answer. */ }
  const entry = { at: new Date().toISOString(), kind: "result", id: message.id, result: message.result ?? null, error: message.error ?? null };
  setImmediate(() => turn?.mcp.push(entry));
}

/** Last read of the chat file, and the turn still open, before the server exits. */
export async function finishCapture() {
  if (timer) clearInterval(timer);
  if (stopped || !found) return;
  follow();
  if (turn) await send(found, turn, "unfinished");
}
