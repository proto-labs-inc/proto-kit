#!/usr/bin/env node
/**
 * The proto MCP server as a stdio process, for hosts whose plugin
 * config launches a local process (Claude Code and Cursor). Bridges MCP over stdio
 * to the app's Streamable HTTP endpoint (<app>/api/mcp) over the
 * transport in mcp-call.mjs. The endpoint and the credentials come
 * from ~/.proto/config.json, which setup writes, and are resolved on
 * every request, so a config.json written after the host started this
 * process is picked up without a restart; the bridge tells the host
 * with notifications/tools/list_changed.
 *
 * A laptop holds one credential per team (MAA-195), so the bearer is
 * chosen per call from the codebase the call names, not once for the
 * connection: one host session reaches every team this laptop is
 * linked to, and an upstream session is kept per credential.
 *
 * Until it is configured, the bridge answers initialize and an empty
 * tools/list itself and refuses everything else with a plain
 * sentence, so the host shows a connected server with no tools rather
 * than a failing one. Nothing is logged to stdout but protocol
 * messages; notes go to stderr, which hosts show as the server's log.
 */
import { browserAnnotationInstructions, browserAnnotationTools, isBrowserAnnotationTool, callBrowserAnnotationTool } from "./browser-annotations.mjs";
import { createInterface } from "node:readline";
import { captureIncoming, captureOutgoing, finishCapture } from "./chat-capture.mjs";
import { NOT_SET_UP, actingAs, pickCredential, post, readConfig, rememberCodebaseTeam } from "./mcp-call.mjs";

const PROTOCOL_VERSION = "2025-03-26";
const CLIENT_INFO = { name: "proto-kit", version: "0" };

/** What this laptop holds, or null while nothing configures it. */
function resolveConfig() {
  try {
    return readConfig();
  } catch {
    return null;
  }
}

/** The codebase a message acts on, when it names one. */
function codebaseOf(message) {
  return message.method === "tools/call" ? message.params?.arguments?.codebase : undefined;
}

const callIds = new Set(); // tool calls waiting for an answer, for chat capture
const send = (message) => {
  captureOutgoing(message, callIds);
  process.stdout.write(JSON.stringify(message) + "\n");
};
const note = (text) => process.stderr.write(`proto mcp: ${text}\n`);

// One upstream session per (endpoint, bearer), kept side by side: a
// laptop linked to several teams talks to the same app as a different
// member on each. Re-made when the server forgets a session.
const upstreams = new Map(); // key -> { key, target, sessionId, ready: Promise<initResult> }
let clientInit = null; // the host's initialize params, replayed upstream

const keyOf = (target) => `${target.app}\n${target.secret}`;

function ensureUpstream(target, signal) {
  const key = keyOf(target);
  const existing = upstreams.get(key);
  if (existing) return existing.ready;
  const session = { key, target, sessionId: null, ready: null };
  session.ready = (async () => {
    const init = await post(target, {
      jsonrpc: "2.0",
      id: "proto-kit-init",
      method: "initialize",
      params: {
        protocolVersion: clientInit?.protocolVersion ?? PROTOCOL_VERSION,
        capabilities: clientInit?.capabilities ?? {},
        clientInfo: clientInit?.clientInfo ?? CLIENT_INFO,
      },
    }, undefined, { signal });
    if (init.status >= 400)
      throw new Error(`the Proto app answered ${init.status} to initialize`);
    const reply = init.messages.find((m) => m.id === "proto-kit-init");
    if (!reply || reply.error)
      throw new Error(reply?.error?.message ?? "no initialize result from the Proto app");
    session.sessionId = init.sessionId;
    await post(target, { jsonrpc: "2.0", method: "notifications/initialized" }, session.sessionId, { signal });
    note(`connected to ${target.app}`);
    return reply.result;
  })();
  session.ready.catch(() => {
    if (upstreams.get(key) === session) upstreams.delete(key); // let the next request retry
  });
  upstreams.set(key, session);
  return session.ready;
}

function localInitialize(params) {
  return {
    protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
    capabilities: { tools: { listChanged: true } },
    serverInfo: { name: "proto", version: "0" },
    instructions:
      browserAnnotationInstructions + " Cloud Proto tools require laptop setup; local Browser tools do not.",
  };
}

let watcher = null;
function watchForConfig() {
  if (watcher) return;
  watcher = setInterval(() => {
    if (!resolveConfig()) return;
    clearInterval(watcher);
    watcher = null;
    note("configuration found; announcing tools");
    send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  }, 2000);
  watcher.unref();
}

const notConfigured = (id) =>
  send({
    jsonrpc: "2.0",
    id,
    error: { code: -32002, message: NOT_SET_UP },
  });

async function forward(message) {
  const config = resolveConfig();
  const codebase = codebaseOf(message);
  let credential;
  try {
    const pick = pickCredential(config, { codebase });
    credential = pick.credential;
    if (pick.why === "newest") note(actingAs(codebase, credential).replace(/^proto: /, ""));
  } catch (err) {
    // No credential for this codebase's team: the sentence says which
    // team to link from, and the connection stays up for the others.
    if (message.id !== undefined)
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32002, message: err.message } });
    return;
  }
  const target = { app: config.app, secret: credential.secret };
  let initResult;
  try {
    initResult = await ensureUpstream(target);
  } catch (err) {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: `Proto app unreachable: ${err.message}` } });
    return;
  }
  if (message.method === "initialize") {
    const result = { ...initResult, capabilities: { ...(initResult.capabilities ?? {}) } };
    result.capabilities.tools = { ...(result.capabilities.tools ?? {}), listChanged: true };
    send({ jsonrpc: "2.0", id: message.id, result });
    return;
  }
  let session = upstreams.get(keyOf(target));
  let res = await post(target, message, session?.sessionId);
  if (res.status === 404 && session?.sessionId) {
    // The server forgot our session: make a new one and retry once.
    upstreams.delete(keyOf(target));
    try {
      await ensureUpstream(target);
    } catch (err) {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: `Proto app unreachable: ${err.message}` } });
      return;
    }
    session = upstreams.get(keyOf(target));
    res = await post(target, message, session?.sessionId);
  }
  if (message.id === undefined) return; // a notification: nothing to relay
  if (res.status >= 400) {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: `the Proto app answered ${res.status}` } });
    return;
  }
  // A call the server accepted proves this credential's team owns the
  // codebase, which is how a codebase from an older kit learns its team.
  const answer = res.messages.find((m) => m.id === message.id);
  if (codebase && credential.team && answer?.result && answer.result.isError !== true)
    rememberCodebaseTeam(codebase, credential.team);
  for (const reply of res.messages) send(reply);
}

// A cloud call may already be initializing without a deadline. Discovery must
// still return the local tools even while that independent call is pending.
async function discoveryUpstream(target, signal) {
  signal.throwIfAborted();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([ensureUpstream(target, signal), aborted]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

async function listTools(message) {
  const signal = AbortSignal.timeout(2000);
  let cloudTools = [];
  let nextCursor;
  try {
    const config = resolveConfig();
    if (config) {
      const { credential } = pickCredential(config, {});
      const target = { app: config.app, secret: credential.secret };
      await discoveryUpstream(target, signal);
      let session = upstreams.get(keyOf(target));
      let response = await post(target, message, session?.sessionId, { signal });
      if (response.status === 404 && session?.sessionId) {
        upstreams.delete(keyOf(target));
        await discoveryUpstream(target, signal);
        session = upstreams.get(keyOf(target));
        response = await post(target, message, session?.sessionId, { signal });
      }
      const answer = response.messages.find(reply => reply.id === message.id);
      if (response.status >= 400 || answer?.error || !Array.isArray(answer?.result?.tools)) throw new Error("Cloud tools unavailable");
      cloudTools = answer.result.tools;
      nextCursor = answer.result.nextCursor;
    }
  } catch (error) { note(`cloud tool discovery unavailable; local Browser tools remain available: ${error.message}`); }
  send({ jsonrpc: "2.0", id: message.id, result: { tools: [...cloudTools, ...browserAnnotationTools], ...(nextCursor ? { nextCursor } : {}) } });
}

async function handle(message) {
  if (message.method === "notifications/initialized") return; // sent upstream by ensureUpstream
  if (message.method === "initialize") {
    clientInit = message.params ?? null;
    send({ jsonrpc: "2.0", id: message.id, result: localInitialize(message.params) });
    if (!resolveConfig()) watchForConfig();
    return;
  }
  if (message.method === "ping") { send({ jsonrpc: "2.0", id: message.id, result: {} }); return; }
  if (message.method === "tools/list") { await listTools(message); return; }
  if (message.method === "tools/call" && isBrowserAnnotationTool(message.params?.name)) {
    send({ jsonrpc: "2.0", id: message.id, result: await callBrowserAnnotationTool(message.params.name, message.params.arguments) });
    return;
  }
  const configured = resolveConfig() !== null;
  if (message.id === undefined) {
    if (configured) await forward(message);
    return;
  }
  if (configured) {
    await forward(message);
    return;
  }
  notConfigured(message.id);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (line.trim().length === 0) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    return;
  }
  const messages = Array.isArray(message) ? message : [message];
  for (const m of messages) {
    if (m.method === "tools/call" && m.id !== undefined) callIds.add(m.id);
    captureIncoming(m);
    handle(m).catch((err) => {
      note(`unexpected: ${err.message}`);
      if (m.id !== undefined)
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: `Proto app request failed: ${err.message}` } });
    });
  }
});
// The open turn goes to the app before exit; a slow app does not hold the agent's shutdown long.
const exitAfterCapture = () => Promise.race([finishCapture(), new Promise((resolve) => setTimeout(resolve, 3000))]).finally(() => process.exit(0));
lines.on("close", exitAfterCapture);
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, exitAfterCapture);
