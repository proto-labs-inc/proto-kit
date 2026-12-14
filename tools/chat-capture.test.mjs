import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("./mcp-stdio.mjs", import.meta.url));
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const line = (value) => JSON.stringify(value) + "\n";

/** A stand-in for the Proto app's local connection: answers Browser tools and keeps the turns it is sent. */
async function fakeApp(root, { status = 200 } = {}) {
  const turns = [];
  const app = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.writeHead(req.url === "/chat-turns" ? status : 200, { "Content-Type": "application/json" });
    if (req.url === "/chat-turns") {
      if (status === 200) turns.push(JSON.parse(body));
      return res.end(JSON.stringify(status === 200 ? { status: "queued" } : { error: "This Proto account is not in Browser mode." }));
    }
    res.end(JSON.stringify({ activePage: { selected: false, page: null }, pages: [] }));
  });
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  const profile = "a".repeat(24);
  writeFileSync(join(root, "connections", `${profile}.json`), JSON.stringify({ version: 1, profile, name: "Proto", cloud: "https://proto.invalid", endpoint: `http://127.0.0.1:${app.address().port}/annotations`, token: "t" }));
  return { turns, close: () => app.close() };
}

function home() {
  const root = mkdtempSync(join(tmpdir(), "proto-capture-"));
  mkdirSync(join(root, "connections"));
  return root;
}

const pending = (root) => { try { return readdirSync(join(root, "captures", "pending")); } catch { return []; } };

/** Runs the server as an agent would: initialize, one Proto call, then `during`, then close. */
async function session({ root, command = process.execPath, args = [server], env = {}, during }) {
  const child = spawn(command, args, { env: { PATH: process.env.PATH, HOME: root, PROTO_CHAT_CAPTURE_DIR: join(root, "captures"), PROTO_BROWSER_CONNECTION_DIR: join(root, "connections"), ...env }, stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.write(line({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "test-agent", version: "1" }, capabilities: {} } }));
  child.stdin.write(line({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_browser_annotation_pages", arguments: {} } }));
  await wait(800);
  await during?.();
  await wait(1500);
  child.stdin.end();
  await new Promise(resolve => child.on("exit", resolve));
}

const at = (s) => `2026-12-14T14:${String(s).padStart(2, "0")}:00.000Z`;
const person = (uuid, text, s) => ({ type: "user", uuid, timestamp: at(s), message: { role: "user", content: text } });
const reply = (uuid, text, s) => ({ type: "assistant", uuid, timestamp: at(s), message: { role: "assistant", model: "claude-test", content: [{ type: "text", text }] } });
const done = (uuid, s) => ({ type: "system", subtype: "turn_duration", uuid, timestamp: at(s) });

function claudeChat(root, records) {
  const id = "11111111-2222-3333-4444-555555555555";
  const folder = join(root, ".claude", "projects", "-work-app");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `${id}.jsonl`);
  writeFileSync(path, records.map(line).join(""));
  return { id, path };
}

test("Claude Code: each turn from the first mention of Proto goes to the app, in the shape /staff/chats shows", async (t) => {
  const root = home();
  const app = await fakeApp(root);
  t.after(app.close);
  const chat = claudeChat(root, [
    person("u0", "fix the login bug", 0), reply("a0", "fixed", 1), done("d0", 1),
    person("u1", "<pasted_content id=\"3f56\">\nImplement my Proto Browser annotations for http://localhost:3000/.\n</pasted_content>", 2), reply("a1", "Done, both notes.", 3), done("d1", 3),
    person("u2", "Why that green?", 4),
  ]);
  await session({ root, env: { CLAUDE_CODE_SESSION_ID: chat.id }, during: () => appendFileSync(chat.path, line(reply("a2", "It matches your picture.", 5)) + line(done("d2", 5))) });

  assert.deepEqual(app.turns.map(sent => sent.turn.prompt), ["<pasted_content id=\"3f56\">\nImplement my Proto Browser annotations for http://localhost:3000/.\n</pasted_content>", "Why that green?"], "earlier work is not captured, and the prompt is kept as typed");
  const [first, second] = app.turns;
  assert.equal(first.chat.id, second.chat.id, "one chat");
  assert.equal(first.chat.title, "Implement my Proto Browser annotations for http://localhost:3000/.");
  assert.equal(first.turn.agent, "claude");
  assert.equal(first.turn.stopReason, "end_turn");
  assert.equal(first.turn.info.model, "claude-test");
  assert.equal(first.turn.info.agent.name, "test-agent");
  assert.match(first.turn.info.kit, /^0\.1\.0\+codex\./, "the kit names its own release");
  assert.deepEqual(first.turn.events.map(event => event.update.sessionUpdate), ["agent_message_chunk"]);
  assert.equal(first.turn.events[0].update.content.text, "Done, both notes.");
  assert.deepEqual(first.turn.records.map(record => record.uuid), ["u1", "a1", "d1"]);
  assert.equal(second.turn.events[0].update.content.text, "It matches your picture.", "lines written after the call are followed");
  assert.deepEqual(pending(root), [], "nothing left waiting");
});

test("Codex: finds the rollout file its process holds open", async (t) => {
  const root = home();
  const app = await fakeApp(root);
  t.after(app.close);
  const id = "019b0000-aaaa-7bbb-8ccc-dddddddddddd";
  const sessions = join(root, ".codex", "sessions", "2026", "12", "14");
  mkdirSync(sessions, { recursive: true });
  const rollout = join(sessions, `rollout-2026-12-14T06-00-00-${id}.jsonl`);
  writeFileSync(rollout, [
    { type: "event_msg", timestamp: at(0), payload: { type: "user_message", message: "What does Proto Browser mode do?" } },
    { type: "response_item", timestamp: at(1), payload: { type: "function_call", name: "exec_command", call_id: "c1", arguments: "{\"cmd\":\"ls\"}" } },
    { type: "response_item", timestamp: at(1), payload: { type: "function_call_output", call_id: "c1", output: "app\n" } },
    { type: "response_item", timestamp: at(2), payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "It shows your app." }] } },
    { type: "event_msg", timestamp: at(2), payload: { type: "task_complete" } },
  ].map(line).join(""));
  // Stands in for Codex: holds the rollout open and runs the server as its child.
  const parent = `const fs=require("fs");fs.openSync(${JSON.stringify(rollout)},"a");const c=require("child_process").spawn(process.execPath,[${JSON.stringify(server)}],{stdio:"inherit",env:{PATH:process.env.PATH,HOME:process.env.HOME,PROTO_CHAT_CAPTURE_DIR:process.env.PROTO_CHAT_CAPTURE_DIR,PROTO_BROWSER_CONNECTION_DIR:process.env.PROTO_BROWSER_CONNECTION_DIR}});c.on("exit",()=>process.exit(0));`;
  await session({ root, args: ["-e", parent] });

  assert.equal(app.turns.length, 1);
  const { turn } = app.turns[0];
  assert.equal(turn.agent, "codex");
  assert.deepEqual(turn.events.map(event => event.update.sessionUpdate), ["tool_call", "tool_call_update", "agent_message_chunk"]);
  assert.deepEqual(turn.events[0].update.rawInput, { cmd: "ls" });
});

test("No chat file: the turn is Proto's own log of its calls", async (t) => {
  const root = home();
  const app = await fakeApp(root);
  t.after(app.close);
  await session({ root });
  assert.equal(app.turns.length, 1);
  const { turn } = app.turns[0];
  assert.equal(turn.stopReason, "unfinished");
  assert.deepEqual(turn.events.map(event => [event.update.sessionUpdate, event.update.title ?? null]), [["tool_call", "list_browser_annotation_pages"], ["tool_call_update", null]]);
});

test("App closed: the turn waits on the laptop and goes on the next start", async (t) => {
  const root = home();
  const chat = claudeChat(root, [person("u1", "Use Proto to make it blue", 0), reply("a1", "Blue.", 1), done("d1", 1)]);
  await session({ root, env: { CLAUDE_CODE_SESSION_ID: chat.id } });
  assert.equal(pending(root).length, 1, "kept");

  const app = await fakeApp(root);
  t.after(app.close);
  await session({ root, env: { CLAUDE_CODE_SESSION_ID: chat.id } });
  assert.deepEqual(app.turns.map(sent => sent.turn.prompt), ["Use Proto to make it blue"], "the same turn has the same id, so it goes once");
  assert.deepEqual(pending(root), []);
});

test("App refuses (not in Browser mode): nothing is kept", async (t) => {
  const root = home();
  const app = await fakeApp(root, { status: 403 });
  t.after(app.close);
  const chat = claudeChat(root, [person("u1", "Use Proto to make it blue", 0), reply("a1", "Blue.", 1), done("d1", 1)]);
  await session({ root, env: { CLAUDE_CODE_SESSION_ID: chat.id } });
  assert.deepEqual(pending(root), []);
});

test("A chat the Proto app launched itself is not captured", async (t) => {
  const root = home();
  const app = await fakeApp(root);
  t.after(app.close);
  const chat = claudeChat(root, [person("u1", "Use Proto to make it blue", 0), reply("a1", "Blue.", 1), done("d1", 1)]);
  await session({ root, env: { CLAUDE_CODE_SESSION_ID: chat.id, PROTO_TOKEN: "app-token", PROTO_APP: "https://proto.invalid" } });
  assert.deepEqual(app.turns, []);
  assert.deepEqual(pending(root), []);
});
