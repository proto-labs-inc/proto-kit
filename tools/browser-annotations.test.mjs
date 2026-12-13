import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';

async function client(root, registry, extra = {}) {
  const env = { ...process.env, PROTO_HOME: root, PROTO_BROWSER_CONNECTION_DIR: registry, ...extra };
  delete env.PROTO_TOKEN;
  delete env.PROTO_APP;
  const child = spawn(process.execPath, [new URL('./mcp-stdio.mjs', import.meta.url).pathname], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let id = 0;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => { const reply = JSON.parse(line); pending.get(reply.id)?.(reply); pending.delete(reply.id); });
  child.stderr.resume();
  const request = async (method, params = {}) => {
    const number = ++id;
    let timer;
    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`No reply for ${method}`)), 7000);
      pending.set(number, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: number, method, params }) + '\n');
    }).finally(() => clearTimeout(timer));
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    return result.result;
  };
  await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'annotation-contract', version: '1' } });
  return { request, close() { lines.close(); child.stdin.end(); child.kill(); } };
}

for (const configured of [false, true]) test(`local tools are discoverable with cloud ${configured ? 'configured but unreachable' : 'not configured'}`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'proto-plugin-annotations-'));
  let bridge;
  try {
    if (configured) writeFileSync(join(root, 'config.json'), JSON.stringify({ app: 'http://127.0.0.1:1', credentials: [{ secret: 'offline-test' }] }));
    bridge = await client(root, join(root, 'connections'));
    assert.deepEqual(await bridge.request('ping'), {}, 'local keepalive must not depend on the cloud');
    const tools = await bridge.request('tools/list');
    assert.deepEqual(tools.tools.map(tool => tool.name).sort(), ['capture_browser_alternate_preview', 'complete_browser_annotations', 'get_browser_page', 'list_browser_annotation_pages', 'read_browser_annotations']);
    const result = await bridge.request('tools/call', { name: 'get_browser_page', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Open the Proto desktop/);
  } finally { bridge?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('profile selection, local-only endpoints, image blocks and argument validation are enforced by the real bridge', async () => {
  const root = mkdtempSync(join(tmpdir(), 'proto-plugin-annotations-'));
  const registry = join(root, 'connections');
  mkdirSync(registry);
  let calls = 0;
  const server = createServer(async (req, res) => {
    calls++;
    assert.equal(req.headers.authorization, 'Bearer private-test-token');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    assert.equal(input.operation, 'read');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ activePage: { selected: false, page: null }, notes: [{ id: 'note', description: 'Make it compact', capture: { kind: 'available', data: 'cG5n', mimeType: 'image/png' } }] }));
  });
  let bridge;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const descriptor = { version: 1, profile: 'a'.repeat(24), name: 'Dev', cloud: 'http://localhost:3000', endpoint: `http://127.0.0.1:${server.address().port}/annotations`, token: 'private-test-token' };
    writeFileSync(join(registry, `${descriptor.profile}.json`), JSON.stringify(descriptor));
    writeFileSync(join(registry, `${'b'.repeat(24)}.json`), JSON.stringify({ ...descriptor, profile: 'b'.repeat(24), name: 'Other' }));
    bridge = await client(root, registry);
    const call = args => bridge.request('tools/call', { name: 'read_browser_annotations', arguments: args });
    assert.equal((await call({ url: 'http://localhost/page' })).isError, true);
    assert.equal(calls, 0, 'ambiguous profiles must not be contacted');
    const read = await call({ profile: descriptor.profile, url: 'http://localhost/page' });
    assert.equal(read.isError, undefined);
    assert.equal(read.content[2].type, 'image');
    assert.equal(read.content[2].data, 'cG5n');
    assert.equal(JSON.parse(read.content[0].text).notes[0].capture.data, undefined);
    assert.equal((await call({ profile: descriptor.profile, url: 'http://localhost/page', path: '/etc/passwd' })).isError, true);
    assert.equal(calls, 1, 'invalid arguments do not reach the desktop');
    const complete = await bridge.request('tools/call', { name: 'complete_browser_annotations', arguments: { url: 'http://localhost/page', ids: [1] } });
    assert.equal(complete.isError, true);
    writeFileSync(join(registry, `${descriptor.profile}.json`), JSON.stringify({ ...descriptor, endpoint: 'http://example.com/annotations' }));
    assert.equal((await call({ profile: descriptor.profile, url: 'http://localhost/page' })).isError, true);
    assert.equal(calls, 1, 'remote endpoint descriptors must never be contacted');
  } finally {
    bridge?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
