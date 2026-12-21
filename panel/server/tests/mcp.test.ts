import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import {
  parseAllowedHosts,
  parseHost,
  isRequestHostAllowed,
} from '../src/host-guard.js';
import {
  clampScreenshotCrop,
  collectDemuxedStream,
  compareSessionFingerprints,
  computeEditorRegion,
  computeHeaderRegion,
  countHeaderInkPixels,
  DEFAULT_EDITOR_MAX_DIFF_PIXELS,
  computeHeaderDigest,
  InputCommandError,
  isInSendButtonZone,
  MIN_HEADER_INK_PIXELS,
  parsePngDimensions,
  parseWechatWindowInfo,
  VideoInspectError,
  type ClickOptions,
  type ScreenshotOptions,
  type ScrollOptions,
  type SessionFingerprint,
  type VideoSendOptions,
  detectPaneFromStrip,
} from '../src/mcp-desktop.js';
import type { RuntimeState } from '../src/docker.js';
import { isBlockedAddress } from '../src/media-import.js';
import {
  isOriginAllowed,
  mediaOrigin,
  MCP_TOOLS,
  MCP_WRITE_TOOLS,
  parseEditorMaxDiffEnv,
  redactScopedJobView,
  registerMcp,
  verifyBearerToken,
  type McpDeps,
} from '../src/mcp.js';
import type { Instance } from '../src/store.js';
import { matchesOpenChatTitle, openChat, type OcrLine, type OpenChatDeps } from '../src/open-chat.js';

test('mediaOrigin prefers WOC_PUBLIC_URL, else derives from request, rejects junk host', () => {
  const req = (host: string, protocol: string) => ({ hostname: host, protocol }) as any;
  // 显式配置优先，并去掉末尾斜杠
  assert.equal(mediaOrigin('https://woc.example.com/', req('internal:8080', 'http')), 'https://woc.example.com');
  // 未配置：按 trustProxy 推导出的 protocol + host（含端口）
  assert.equal(mediaOrigin('', req('panel.lan:8080', 'https')), 'https://panel.lan:8080');
  assert.equal(mediaOrigin('', req('127.0.0.1:8080', 'http')), 'http://127.0.0.1:8080');
  // Host 含可疑字符 / 为空 → 放弃，退回相对路径
  assert.equal(mediaOrigin('', req('evil/../x', 'http')), undefined);
  assert.equal(mediaOrigin('', req('a@b', 'http')), undefined);
  assert.equal(mediaOrigin('', req('', 'http')), undefined);
});

// Minimal valid 1x1 PNG with exact IHDR dimensions (width, height) for unit & integration tests.
function makeTestPng(width = 1280, height = 616): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const crc = Buffer.alloc(4, 0);
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc, iend]);
}

function rawHttp(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const u = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: opts.method ?? 'POST',
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('HTTP test request timeout')));
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

const TEST_TOKEN = 'test-mcp-secret-token-0123456789abcdef';
const MCP_HEADERS = {
  authorization: `Bearer ${TEST_TOKEN}`,
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

const RUNNING_INST: Instance = {
  id: 'a1b2c3d4e5',
  name: 'Work',
  appType: 'wechat',
  containerName: 'woc-wx-a1b2c3d4e5',
  volumeName: 'woc-data-a1b2c3d4e5',
  kasmUser: 'woc',
  kasmPassword: 'SUPER_SECRET_KASM_PASSWORD_DO_NOT_LEAK',
  createdAt: '2026-09-01T00:00:00.000Z',
  createdBy: 'admin-1',
};

const STOPPED_INST: Instance = {
  id: 'f6e5d4c3b2',
  name: 'Backup',
  appType: 'wechat',
  containerName: 'woc-wx-f6e5d4c3b2',
  volumeName: 'woc-data-f6e5d4c3b2',
  kasmUser: 'woc',
  kasmPassword: 'ANOTHER_SECRET_PASSWORD',
  createdAt: '2026-09-02T00:00:00.000Z',
  createdBy: 'admin-1',
};

// ---------- Pure helper unit tests ----------

test('verifyBearerToken checks scheme and exact token in constant time', () => {
  assert.equal(verifyBearerToken(`Bearer ${TEST_TOKEN}`, TEST_TOKEN), true);
  assert.equal(verifyBearerToken(`bearer ${TEST_TOKEN}`, TEST_TOKEN), true);
  assert.equal(verifyBearerToken(`Bearer ${TEST_TOKEN}x`, TEST_TOKEN), false);
  assert.equal(verifyBearerToken(`Bearer wrong`, TEST_TOKEN), false);
  assert.equal(verifyBearerToken(`Basic ${TEST_TOKEN}`, TEST_TOKEN), false);
  assert.equal(verifyBearerToken(undefined, TEST_TOKEN), false);
  assert.equal(verifyBearerToken(`Bearer ${TEST_TOKEN}`, ''), false);
});

test('isOriginAllowed permits absent origin, loopback, RFC1918, allowlist; rejects foreign origins', () => {
  const allow = parseAllowedHosts('*.example.com');
  assert.equal(isOriginAllowed(undefined, allow), true);
  assert.equal(isOriginAllowed('http://127.0.0.1:36080', allow), true);
  assert.equal(isOriginAllowed('http://localhost:3000', allow), true);
  assert.equal(isOriginAllowed('http://192.168.1.10:36080', allow), true);
  assert.equal(isOriginAllowed('https://woc.example.com', allow), true);
  assert.equal(isOriginAllowed('https://evil.attacker.test', allow), false);
  assert.equal(isOriginAllowed('null', allow), false);
  assert.equal(isOriginAllowed('javascript:alert(1)', allow), false);
  assert.equal(isOriginAllowed('', allow), false);
});

test('parseWechatWindowInfo parses display and WeChat window geometry', () => {
  const raw = 'DISPLAY\t:1\t1836\t884\nWINDOW\t10485776\t0\t0\t1836\t884\t微信\n';
  const info = parseWechatWindowInfo(raw);
  assert.equal(info.display, ':1');
  assert.equal(info.displayWidth, 1836);
  assert.equal(info.displayHeight, 884);
  assert.deepEqual(info.wechatWindow, {
    id: '10485776',
    x: 0,
    y: 0,
    width: 1836,
    height: 884,
    title: '微信',
  });

  const noWin = parseWechatWindowInfo('DISPLAY\t:1\t1280\t720\n');
  assert.equal(noWin.wechatWindow, null);
  assert.throws(() => parseWechatWindowInfo('DISPLAY\t:1\t0\t0\n'));
});

test('parsePngDimensions and clampScreenshotCrop validate and clamp safely', () => {
  assert.deepEqual(parsePngDimensions(makeTestPng(1280, 616)), { width: 1280, height: 616 });
  assert.throws(() => parsePngDimensions(Buffer.from('not a png')));
  assert.deepEqual(
    clampScreenshotCrop({ x: -10, y: 20, width: 5000, height: 400 }, 1836, 884),
    { x: 0, y: 20, width: 1836, height: 400 },
  );
  assert.throws(() => clampScreenshotCrop({ x: 0, y: 0, width: 0, height: 100 }, 1836, 884));
});

test('collectDemuxedStream handles close immediately after end while exec.inspect is pending', async () => {
  const png = makeTestPng(320, 240);
  const emitter = Object.assign(new EventEmitter(), { destroyed: false, destroy() { this.destroyed = true; } });
  let resolveInspect!: (v: { Running: boolean; ExitCode: number }) => void;
  const inspectPromise = new Promise<{ Running: boolean; ExitCode: number }>((r) => {
    resolveInspect = r;
  });

  const promise = collectDemuxedStream(
    emitter,
    (_s, stdout) => {
      queueMicrotask(() => {
        stdout.write(png.subarray(0, 16));
        stdout.write(png.subarray(16));
        emitter.emit('end');
        // TCP docker-socket-proxy often emits 'close' immediately after 'end' before exec.inspect resolves
        emitter.emit('close');
        setTimeout(() => resolveInspect({ Running: false, ExitCode: 0 }), 20);
      });
    },
    () => inspectPromise,
    { timeoutMs: 2000, maxBytes: 1024 * 1024 },
  );

  const out = await promise;
  assert.ok(out.equals(png));
  assert.equal(emitter.destroyed, false);

  // Premature close BEFORE end still rejects cleanly
  const emitter2 = Object.assign(new EventEmitter(), { destroy() {} });
  await assert.rejects(
    collectDemuxedStream(
      emitter2,
      () => queueMicrotask(() => emitter2.emit('close')),
      async () => ({ Running: false, ExitCode: 0 }),
      { timeoutMs: 2000 },
    ),
    /截屏连接异常中断/,
  );

  // Exceeding maxBytes rejects cleanly
  const emitter3 = Object.assign(new EventEmitter(), { destroy() {} });
  await assert.rejects(
    collectDemuxedStream(
      emitter3,
      (_s, stdout) => queueMicrotask(() => stdout.write(Buffer.alloc(100))),
      async () => ({ Running: false, ExitCode: 0 }),
      { timeoutMs: 2000, maxBytes: 50 },
    ),
    /超出上限/,
  );
});

// ---------- Fastify + host-guard + registerMcp integration tests ----------

async function buildMockMcpServer(overrides: Partial<McpDeps> = {}) {
  const allowedHosts = parseAllowedHosts('*.example.com');
  const logs: string[] = [];
  const called: string[] = [];
  const runtimes: Record<string, RuntimeState> = {
    [RUNNING_INST.id]: 'running',
    [STOPPED_INST.id]: 'stopped',
  };
  let lastShotOpts: ScreenshotOptions | undefined;

  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (req, reply) => {
    if (!isRequestHostAllowed(req.headers.host, req.headers['x-forwarded-host'], allowedHosts)) {
      reply.code(400).send({
        error: 'Host header not allowed',
        host: parseHost(req.headers.host) || null,
      });
    }
  });
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, _body, done) => done(null, null));

  const deps: McpDeps = {
    authToken: TEST_TOKEN,
    allowedHosts,
    panelVersion: 'v9.9.9-test',
    dockerHealthy: async () => true,
    listInstances: () => [RUNNING_INST, STOPPED_INST],
    findInstance: (id) => [RUNNING_INST, STOPPED_INST].find((i) => i.id === id),
    instanceRuntime: async (inst) => runtimes[inst.id] ?? 'missing',
    instanceUptimeSec: async (inst) => (runtimes[inst.id] === 'running' ? 3600 : null),
    instanceMemoryMB: async (inst) => {
      called.push(`mem:${inst.id}`);
      return 878;
    },
    instanceHttpHealthy: async (inst) => {
      called.push(`http:${inst.id}`);
      return true;
    },
    wechatStatus: async (inst) => {
      called.push(`wx:${inst.id}`);
      return { phase: 'done', percent: 100, installed: true, version: '4.1.1.8', message: 'ok', updatedAt: 1 };
    },
    instanceLogs: async (inst, tail = 100) => {
      called.push(`logs:${inst.id}:${tail}`);
      return 'line1\nline2\n' + 'x'.repeat(70_000);
    },
    readInstanceLog: () => `[${new Date().toISOString()}] persisted restart note\n`,
    listInstanceFiles: async (inst) => {
      called.push(`files:${inst.id}`);
      return [{ name: 'report.pdf', size: 12345, mtime: 1700000000 }];
    },
    wechatWindowInfo: async (inst) => {
      called.push(`win:${inst.id}`);
      return {
        display: ':1',
        displayWidth: 1836,
        displayHeight: 884,
        wechatWindow: { id: '10485776', x: 0, y: 0, width: 1836, height: 884, title: '微信' },
      };
    },
    captureInstanceScreenshot: async (inst, opts) => {
      called.push(`shot:${inst.id}`);
      lastShotOpts = opts;
      const w = opts?.crop ? Math.round(opts.crop.width) : opts?.maxWidth === 0 ? 1836 : opts?.maxWidth ?? 1280;
      const h = opts?.crop ? Math.round(opts.crop.height) : 616;
      const png = makeTestPng(w, h);
      return {
        png,
        displayWidth: 1836,
        displayHeight: 884,
        imageWidth: w,
        imageHeight: h,
        maxWidth: opts?.maxWidth ?? 1280,
        crop: opts?.crop ?? null,
        wechatWindow: { id: '10485776', x: 0, y: 0, width: 1836, height: 884, title: '微信' },
        bytes: png.length,
        durationMs: 42,
      };
    },
    effectiveLimits: () => ({ soft: 1500, hard: 1843 }),
    activeVncViewerCount: (id) => (id === RUNNING_INST.id ? 1 : 0),
    getControlLock: (id) =>
      id === RUNNING_INST.id ? { active: true, holder: 'admin', ageMs: 1200 } : { active: false, holder: null, ageMs: null },
    hasActiveSession: (id) => id === RUNNING_INST.id,
    log: (line) => logs.push(line),
    ...overrides,
  };

  const mcp = registerMcp(app, deps);
  app.setNotFoundHandler((req, reply) => {
    const url = req.raw.url || '';
    if (url.startsWith('/api') || url.startsWith('/desktop') || url === '/mcp' || url.startsWith('/mcp/') || url.startsWith('/mcp?')) {
      return reply.code(404).send({ error: 'not found' });
    }
    return reply.type('text/html').send('<html>spa</html>');
  });

  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  return {
    url,
    logs,
    called,
    getLastShotOpts: () => lastShotOpts,
    agentSessions: mcp.agentSessions,
    close: () => app.close(),
  };
}

test('MCP disabled when MCP_AUTH_TOKEN is unset/empty: returns 404 JSON (not SPA HTML)', async () => {
  const srv = await buildMockMcpServer({ authToken: '' });
  try {
    const postRes = await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(postRes.status, 404);
    assert.equal(JSON.parse(postRes.body).error, 'not found');
    assert.ok(!postRes.body.includes('<html>'));

    const getRes = await rawHttp(`${srv.url}/mcp`, { method: 'GET' });
    assert.equal(getRes.status, 404);
    assert.equal(JSON.parse(getRes.body).error, 'not found');
  } finally {
    await srv.close();
  }
});

test('MCP security gates: 401 auth, 400 illegal Host, 403 illegal Origin, 405 GET/DELETE', async () => {
  const srv = await buildMockMcpServer();
  try {
    // Missing auth
    const noAuth = await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: MCP_HEADERS.accept },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(noAuth.status, 401);

    // Wrong token + cookie alone does not authenticate
    const badAuth = await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer totally-wrong',
        cookie: 'woc_sess=some-session-cookie',
        'content-type': 'application/json',
        accept: MCP_HEADERS.accept,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(badAuth.status, 401);

    // Illegal Host header rejected by real host-guard (400)
    const badHost = await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, host: 'evil.attacker.test' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(badHost.status, 400);
    assert.equal(JSON.parse(badHost.body).error, 'Host header not allowed');

    // Illegal Origin header rejected with 403
    const badOrigin = await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, origin: 'https://evil.attacker.test' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(JSON.parse(badOrigin.body).error, 'Origin not allowed');

    // GET and DELETE return 405 with Allow: POST
    const getRes = await rawHttp(`${srv.url}/mcp`, {
      method: 'GET',
      headers: { authorization: MCP_HEADERS.authorization },
    });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.allow, 'POST');

    const delRes = await rawHttp(`${srv.url}/mcp`, {
      method: 'DELETE',
      headers: { authorization: MCP_HEADERS.authorization },
    });
    assert.equal(delRes.status, 405);
    assert.equal(delRes.headers.allow, 'POST');

    // Never log the auth token
    assert.ok(!srv.logs.join('\n').includes(TEST_TOKEN));
  } finally {
    await srv.close();
  }
});

test('MCP end-to-end POST /mcp: initialize, tools/list, and all 7 read-only tools + stopped paths', async () => {
  const srv = await buildMockMcpServer();
  const rpc = async (id: number, method: string, params?: Record<string, unknown>, extraHeaders?: Record<string, string>) => {
    const res = await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, ...extraHeaders },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
    });
    assert.equal(res.status, 200, `Expected 200 for ${method}, got ${res.status}: ${res.body}`);
    assert.equal(res.headers['cache-control'], 'no-store, max-age=0');
    return JSON.parse(res.body);
  };

  try {
    // 1. initialize (with allowed LAN Origin)
    const init = await rpc(
      1,
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
      { origin: 'http://192.168.1.10:36080' },
    );
    assert.equal(init.result.serverInfo.name, 'woc-panel-mcp');

    // 2. tools/list — exact 11 read-only tools
    const list = await rpc(2, 'tools/list');
    const names = list.result.tools.map((t: any) => t.name);
    assert.deepEqual(names, MCP_TOOLS.map((t) => t.name));
    assert.equal(names.length, 11);
    for (const tool of list.result.tools) {
      assert.equal(tool.annotations?.readOnlyHint, true);
      assert.equal(tool.annotations?.destructiveHint, false);
    }

    // 3. woc_health
    const health = await rpc(3, 'tools/call', { name: 'woc_health', arguments: {} });
    const healthData = JSON.parse(health.result.content[0].text);
    assert.equal(healthData.ok, true);
    assert.equal(healthData.socket_proxy_ok, true);
    assert.deepEqual(healthData.instances, { total: 2, running: 1, stopped: 1, missing: 0 });

    // 4. woc_list_instances — never leaks kasmPassword / kasmUser
    const instList = await rpc(4, 'tools/call', { name: 'woc_list_instances', arguments: {} });
    const instText = instList.result.content[0].text;
    assert.ok(!instText.includes('SUPER_SECRET_KASM_PASSWORD'));
    assert.ok(!instText.includes('kasmPassword'));
    const instData = JSON.parse(instText);
    assert.equal(instData.instances.length, 2);
    assert.equal(instData.instances[0].runtime, 'running');
    assert.equal(instData.instances[0].memory_mb, 878);
    assert.equal(instData.instances[1].runtime, 'stopped');
    assert.equal(instData.instances[1].instance_stopped, true);
    assert.equal(instData.instances[1].memory_mb, null);

    // 5. woc_instance_status (running & stopped)
    const statusRun = await rpc(5, 'tools/call', {
      name: 'woc_instance_status',
      arguments: { instance_id: RUNNING_INST.id },
    });
    const statusRunData = JSON.parse(statusRun.result.content[0].text);
    assert.equal(statusRunData.instance_stopped, false);
    assert.equal(statusRunData.vnc_http_healthy, true);
    assert.equal(statusRunData.wechat.version, '4.1.1.8');
    assert.deepEqual(statusRunData.watchdog_limits_mb, { soft: 1500, hard: 1843 });

    const statusStop = await rpc(6, 'tools/call', {
      name: 'woc_instance_status',
      arguments: { instance_id: STOPPED_INST.id },
    });
    const statusStopData = JSON.parse(statusStop.result.content[0].text);
    assert.equal(statusStopData.instance_stopped, true);
    assert.equal(statusStopData.wechat, null);
    assert.ok(!srv.called.includes(`wx:${STOPPED_INST.id}`));
    assert.ok(!srv.called.includes(`http:${STOPPED_INST.id}`));

    // 6. woc_get_logs (running + byte cap + stopped + history)
    const logsRun = await rpc(7, 'tools/call', {
      name: 'woc_get_logs',
      arguments: { instance_id: RUNNING_INST.id, tail: 999 },
    });
    const logsRunData = JSON.parse(logsRun.result.content[0].text);
    assert.equal(logsRunData.tail, 500);
    assert.equal(logsRunData.live_truncated, true);
    assert.ok(Buffer.byteLength(logsRunData.live, 'utf8') <= 64 * 1024);

    const logsStop = await rpc(8, 'tools/call', {
      name: 'woc_get_logs',
      arguments: { instance_id: STOPPED_INST.id, include_history: true, range: '24h' },
    });
    const logsStopData = JSON.parse(logsStop.result.content[0].text);
    assert.equal(logsStopData.instance_stopped, true);
    assert.equal(logsStopData.live, null);
    assert.ok(logsStopData.history.includes('persisted restart note'));

    // 7. woc_list_files (running & stopped)
    const filesRun = await rpc(9, 'tools/call', {
      name: 'woc_list_files',
      arguments: { instance_id: RUNNING_INST.id },
    });
    assert.equal(JSON.parse(filesRun.result.content[0].text).files[0].name, 'report.pdf');

    const filesStop = await rpc(10, 'tools/call', {
      name: 'woc_list_files',
      arguments: { instance_id: STOPPED_INST.id },
    });
    assert.equal(JSON.parse(filesStop.result.content[0].text).error, 'instance_stopped');
    assert.ok(!srv.called.includes(`files:${STOPPED_INST.id}`));

    // 8. woc_window_info (running & stopped)
    const winRun = await rpc(11, 'tools/call', {
      name: 'woc_window_info',
      arguments: { instance_id: RUNNING_INST.id },
    });
    const winData = JSON.parse(winRun.result.content[0].text);
    assert.equal(winData.display_width, 1836);
    assert.equal(winData.wechat_window.title, '微信');

    const winStop = await rpc(12, 'tools/call', {
      name: 'woc_window_info',
      arguments: { instance_id: STOPPED_INST.id },
    });
    assert.equal(JSON.parse(winStop.result.content[0].text).error, 'instance_stopped');
    assert.ok(!srv.called.includes(`win:${STOPPED_INST.id}`));

    // 9. woc_screenshot (running with crop, full_resolution, stopped, and privacy check)
    const shotRun = await rpc(13, 'tools/call', {
      name: 'woc_screenshot',
      arguments: {
        instance_id: RUNNING_INST.id,
        crop: { x: 100, y: 20, width: 600, height: 400 },
      },
    });
    assert.equal(shotRun.result.content.length, 2);
    assert.equal(shotRun.result.content[0].type, 'image');
    assert.equal(shotRun.result.content[0].mimeType, 'image/png');
    const decodedPng = Buffer.from(shotRun.result.content[0].data, 'base64');
    assert.deepEqual(parsePngDimensions(decodedPng), { width: 600, height: 400 });
    const shotMeta = JSON.parse(shotRun.result.content[1].text);
    assert.equal(shotMeta.image_width, 600);
    assert.equal(shotMeta.display_width, 1836);
    assert.equal(shotMeta.wechat_window.title, '微信');
    // Privacy: logs must NEVER contain base64 image data
    assert.ok(!srv.logs.join('\n').includes(shotRun.result.content[0].data));

    await rpc(14, 'tools/call', {
      name: 'woc_screenshot',
      arguments: { instance_id: RUNNING_INST.id, full_resolution: true },
    });
    assert.equal(srv.getLastShotOpts()?.maxWidth, 0);

    const shotStop = await rpc(15, 'tools/call', {
      name: 'woc_screenshot',
      arguments: { instance_id: STOPPED_INST.id },
    });
    assert.equal(JSON.parse(shotStop.result.content[0].text).error, 'instance_stopped');
    assert.ok(!srv.called.includes(`shot:${STOPPED_INST.id}`));
  } finally {
    await srv.close();
  }
});

// ---------- Live booted src/index.ts HTTP verification ----------

async function withBootedPanel(
  extraEnv: Record<string, string | undefined>,
  run: (url: string) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'woc-mcp-http-'));
  writeFileSync(join(dir, 'index.html'), '<html>spa-fallback</html>');
  // Stand-in Docker API: answers /_ping so the panel does not wait for (or touch) a real Docker, and 404s the rest.
  const fakeDocker = createServer((req, res) => {
    if (req.url?.endsWith('/_ping')) return res.writeHead(200, { 'content-type': 'text/plain' }).end('OK');
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"not available in tests"}');
  });
  await new Promise<void>((r) => fakeDocker.listen(0, '127.0.0.1', r));
  const dockerPort = (fakeDocker.address() as { port: number }).port;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: '0',
    STATIC_DIR: dir,
    PANEL_DATA: join(dir, 'accounts.json'),
    PANEL_ADMIN_USER: 'TestAdmin',
    PANEL_ADMIN_PASSWORD: 'isolated-test-password',
    WOC_DOCKER_NETWORK: 'test-no-docker',
    DOCKER_HOST: `tcp://127.0.0.1:${dockerPort}`,
    WOC_INSTANCE_MEM_SOFT_MB: '0',
    WOC_INSTANCE_MEM_HARD_MB: '0',
    WOC_WATCHDOG_INTERVAL_SEC: '0',
  };
  delete env.MCP_AUTH_TOKEN;
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('booted panel startup timed out')), 10000);
      child.stdout.on('data', (data) => {
        output += data;
        const m = output.match(/Server listening at (http:\/\/127\.0\.0\.1:\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`booted panel exited early (${code})`));
      });
    });
    await run(url);
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit');
    fakeDocker.closeAllConnections();
    await new Promise((r) => fakeDocker.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
}

test('real panel boot: /mcp is disabled (404 JSON, not SPA HTML) when MCP_AUTH_TOKEN is unset', { timeout: 20000 }, async () => {
  await withBootedPanel({ MCP_AUTH_TOKEN: undefined }, async (url) => {
    const res = await rawHttp(`${url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(res.status, 404);
    assert.equal(JSON.parse(res.body).error, 'not found');
    assert.ok(!res.body.includes('<html>'));
  });
});

test('real panel boot: /mcp enforces auth/host/origin/method and serves initialize, tools/list, and woc_health gracefully without Docker', { timeout: 20000 }, async () => {
  await withBootedPanel({ MCP_AUTH_TOKEN: TEST_TOKEN }, async (url) => {
    // Missing auth -> 401
    assert.equal(
      (await rawHttp(`${url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status,
      401,
    );
    // Illegal Host -> 400 (host-guard)
    assert.equal(
      (await rawHttp(`${url}/mcp`, { method: 'POST', headers: { ...MCP_HEADERS, host: 'evil.attacker.test' }, body: '{}' })).status,
      400,
    );
    // Illegal Origin -> 403
    assert.equal(
      (await rawHttp(`${url}/mcp`, { method: 'POST', headers: { ...MCP_HEADERS, origin: 'https://evil.attacker.test' }, body: '{}' })).status,
      403,
    );
    // GET -> 405
    const getRes = await rawHttp(`${url}/mcp`, { method: 'GET', headers: { authorization: MCP_HEADERS.authorization } });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.allow, 'POST');

    // initialize
    const initRes = await rawHttp(`${url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'live-test', version: '1.0' } },
      }),
    });
    assert.equal(initRes.status, 200);
    assert.equal(JSON.parse(initRes.body).result.serverInfo.name, 'woc-panel-mcp');

    // tools/list
    const listRes = await rawHttp(`${url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(listRes.status, 200);
    assert.equal(JSON.parse(listRes.body).result.tools.length, 11);

    // woc_health against the stand-in Docker: ping answers, no instances registered
    const healthRes = await rawHttp(`${url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'woc_health', arguments: {} },
      }),
    });
    assert.equal(healthRes.status, 200);
    const healthPayload = JSON.parse(JSON.parse(healthRes.body).result.content[0].text);
    assert.equal(healthPayload.ok, true);
    assert.equal(healthPayload.socket_proxy_ok, true);
    assert.equal(healthPayload.instances.total, 0);
  });
});

// ---------- Controlled write tools & native 1:1 header / editor fingerprint ----------

function makeGrayBitmap(size: number, fill = 237, inkOffset = 0, inkCount = 0, inkVal = 30): Buffer {
  const buf = Buffer.alloc(size, fill);
  for (let i = inkOffset; i < Math.min(buf.length, inkOffset + inkCount); i++) {
    buf[i] = inkVal;
  }
  return buf;
}

function makeTestFingerprint(opts: {
  displayWidth?: number;
  displayHeight?: number;
  winW?: number;
  winH?: number;
  headerGray?: Buffer;
  editorGray?: Buffer;
} = {}): SessionFingerprint {
  const displayWidth = opts.displayWidth ?? 1836;
  const displayHeight = opts.displayHeight ?? 884;
  const wechatWindow = {
    id: '10485776',
    x: 0,
    y: 0,
    width: opts.winW ?? displayWidth,
    height: opts.winH ?? displayHeight,
    title: '微信',
  };
  const headerRegion = computeHeaderRegion(wechatWindow, displayWidth, displayHeight)!;
  const editorRegion = computeEditorRegion(wechatWindow, displayWidth, displayHeight)!;
  const headerSize = headerRegion.width * headerRegion.height; // 280*34 = 9520
  const editorSize = editorRegion.width * editorRegion.height; // native 1:1, 1493*82 = 122426
  const headerGray = opts.headerGray ?? makeGrayBitmap(headerSize, 237, 200, 240, 25);
  const editorGray = opts.editorGray ?? makeGrayBitmap(editorSize, 250, 16 * editorRegion.width + 24, 120, 40);
  const { bg: headerBg, inkPixels: headerInkPixels } = countHeaderInkPixels(headerGray);
  return {
    displayWidth,
    displayHeight,
    wechatWindow,
    headerRegion,
    editorRegion,
    headerGray,
    editorGray,
    headerInkPixels,
    headerBg,
    headerDigest: computeHeaderDigest(headerGray, headerRegion.width, headerRegion.height),
    digest: '0123456789abcdef',
  };
}

const EDITOR_BYTES = 1493 * 82;
// Editor bitmap as it looks once the draft has left the input box.
const emptyEditorGray = () => makeGrayBitmap(EDITOR_BYTES, 250, 0, 0);
const textBlock = (res: any) => JSON.parse(res.result.content.find((c: any) => c.type === 'text').text);

test('computeHeaderRegion, countHeaderInkPixels, exact 1:1 header match (0px tolerance), and decoupled editor', () => {
  const win = { id: '1', x: 0, y: 0, width: 1836, height: 884, title: '微信' };
  const headerRegion = computeHeaderRegion(win, 1836, 884);
  assert.deepEqual(headerRegion, { x: 323, y: 44, width: 280, height: 34 });
  const editorRegion = computeEditorRegion(win, 1836, 884);
  assert.deepEqual(editorRegion, { x: 323, y: 742, width: 1493, height: 82 });
  assert.equal(computeHeaderRegion({ ...win, width: 400, height: 200 }, 1836, 884), null);
  assert.equal(computeEditorRegion({ ...win, width: 400, height: 200 }, 1836, 884), null);

  // Send button zone guard
  assert.equal(isInSendButtonZone(1750, 850, win), true);
  assert.equal(isInSendButtonZone(1676, 812, win), true);
  assert.equal(isInSendButtonZone(1675, 850, win), false);
  assert.equal(isInSendButtonZone(1750, 811, win), false);
  assert.equal(isInSendButtonZone(1750, 850, null), false);

  // Blank header ink detection
  const headerBytes = 280 * 34;
  const blankBuf = makeGrayBitmap(headerBytes, 237, 0, 0);
  assert.deepEqual(countHeaderInkPixels(blankBuf), { bg: 237, inkPixels: 0, totalPixels: headerBytes });
  const sparseBuf = makeGrayBitmap(headerBytes, 237, 100, MIN_HEADER_INK_PIXELS - 1, 20);
  assert.equal(countHeaderInkPixels(sparseBuf).inkPixels, MIN_HEADER_INK_PIXELS - 1);

  // 4. Identical header MUST match (diff_pixels === 0)
  const fpA = makeTestFingerprint({
    headerGray: makeGrayBitmap(headerBytes, 237, 300, 240, 20), // simulated 2-char Chinese title A
  });
  const fpSame = makeTestFingerprint({
    headerGray: Buffer.from(fpA.headerGray),
    editorGray: Buffer.from(fpA.editorGray),
  });
  const sameCmp = compareSessionFingerprints(fpA, fpSame);
  assert.equal(sameCmp.match, true);
  assert.equal(sameCmp.headerCheck.match, true);
  assert.equal(sameCmp.headerCheck.diffPixels, 0);
  assert.equal(sameCmp.editorCheck.enforced, true);
  assert.equal(sameCmp.editorCheck.maxDiffPixels, DEFAULT_EDITOR_MAX_DIFF_PIXELS);
  assert.equal(sameCmp.editorCheck.diffPixels, 0);
  assert.equal(sameCmp.editorCheck.match, true);

  // 3. Single 1-pixel difference in header MUST be rejected (diff_pixels: 1 -> session_fingerprint_mismatch)
  const onePxGray = Buffer.from(fpA.headerGray);
  onePxGray[500] = onePxGray[500] === 237 ? 236 : 237;
  const fpOnePx = makeTestFingerprint({ headerGray: onePxGray, editorGray: fpA.editorGray });
  const onePxCmp = compareSessionFingerprints(fpA, fpOnePx);
  assert.equal(onePxCmp.match, false);
  assert.equal(onePxCmp.reason, 'session_fingerprint_mismatch');
  assert.equal(onePxCmp.headerCheck.diffPixels, 1);

  // 1. Short 2-char title cross-chat MUST mismatch (diff_pixels > 0 -> session_fingerprint_mismatch)
  const fpShortB = makeTestFingerprint({
    headerGray: makeGrayBitmap(headerBytes, 237, 560, 240, 20), // distinct 2-char Chinese title B
    editorGray: fpA.editorGray,
  });
  const crossCmp = compareSessionFingerprints(fpA, fpShortB);
  assert.equal(crossCmp.match, false);
  assert.equal(crossCmp.reason, 'session_fingerprint_mismatch');
  assert.equal(crossCmp.headerCheck.diffPixels, 480);

  // 5. Default editor check is pixel-exact on the native 1:1 bitmap (DEFAULT_EDITOR_MAX_DIFF_PIXELS = 0); null opts into diagnostic-only
  assert.equal(DEFAULT_EDITOR_MAX_DIFF_PIXELS, 0);
  assert.equal(fpA.editorGray.length, 1493 * 82);
  const fpEditedEditor = makeTestFingerprint({
    headerGray: Buffer.from(fpA.headerGray),
    editorGray: makeGrayBitmap(EDITOR_BYTES, 250, 500, 300, 15),
  });
  const defaultEnforcedFail = compareSessionFingerprints(fpA, fpEditedEditor);
  assert.equal(defaultEnforcedFail.match, false);
  assert.equal(defaultEnforcedFail.reason, 'editor_fingerprint_mismatch');
  assert.equal(defaultEnforcedFail.editorCheck.enforced, true);
  assert.equal(defaultEnforcedFail.editorCheck.maxDiffPixels, DEFAULT_EDITOR_MAX_DIFF_PIXELS);

  const diagCmp = compareSessionFingerprints(fpA, fpEditedEditor, { editorMaxDiffPixels: null });
  assert.equal(diagCmp.match, true);
  assert.equal(diagCmp.headerCheck.diffPixels, 0);
  assert.equal(diagCmp.editorCheck.enforced, false);
  assert.equal(diagCmp.editorCheck.maxDiffPixels, null);
  assert.ok(diagCmp.editorCheck.diffPixels > 100);

  // A single differing editor pixel is rejected by default; a calibrated tolerance can still be injected
  const onePxEditor = Buffer.from(fpA.editorGray);
  onePxEditor[90_000] = onePxEditor[90_000] === 250 ? 249 : 250;
  const fpOnePxEditor = makeTestFingerprint({ headerGray: Buffer.from(fpA.headerGray), editorGray: onePxEditor });
  const onePxEditorCmp = compareSessionFingerprints(fpA, fpOnePxEditor);
  assert.equal(onePxEditorCmp.match, false);
  assert.equal(onePxEditorCmp.reason, 'editor_fingerprint_mismatch');
  assert.equal(onePxEditorCmp.editorCheck.diffPixels, 1);
  assert.equal(onePxEditorCmp.editorCheck.totalPixels, EDITOR_BYTES);
  const tinyDiffEditor = Buffer.from(fpA.editorGray);
  for (let i = 0; i < 4; i++) tinyDiffEditor[2000 + i] = 20;
  const fpTinyDiff = makeTestFingerprint({ headerGray: Buffer.from(fpA.headerGray), editorGray: tinyDiffEditor });
  const tinyOk = compareSessionFingerprints(fpA, fpTinyDiff, { editorMaxDiffPixels: 4 });
  assert.equal(tinyOk.match, true);
  assert.equal(tinyOk.editorCheck.diffPixels, 4);
  assert.equal(compareSessionFingerprints(fpA, fpTinyDiff, { editorMaxDiffPixels: 3 }).match, false);

  // 粘贴图片后输入区里的闪烁光标是一条很高的窄竖条；这种差异按光标闪烁忽略，其它改动仍然拒绝
  const caretEditor = Buffer.from(fpA.editorGray);
  for (let y = 0; y < 82; y++) {
    caretEditor[y * 1493 + 100] = 20;
    caretEditor[y * 1493 + 101] = 20;
  }
  const fpCaret = makeTestFingerprint({ headerGray: Buffer.from(fpA.headerGray), editorGray: caretEditor });
  const caretCmp = compareSessionFingerprints(fpA, fpCaret);
  assert.equal(caretCmp.match, true);
  assert.equal(caretCmp.editorCheck.diffPixels, 164);
  // 同样是窄竖条，但只占几行就不能当光标忽略
  const shortBar = Buffer.from(fpA.editorGray);
  for (let y = 0; y < 4; y++) shortBar[y * 1493 + 100] = 20;
  const fpShortBar = makeTestFingerprint({ headerGray: Buffer.from(fpA.headerGray), editorGray: shortBar });
  assert.equal(compareSessionFingerprints(fpA, fpShortBar).match, false);

  // header_digest identifies the title bitmap only: same header -> same digest, 1px change -> different digest
  assert.match(fpA.headerDigest, /^[0-9a-f]{32}$/);
  assert.equal(fpA.headerDigest, fpEditedEditor.headerDigest);
  assert.notEqual(fpA.headerDigest, fpOnePx.headerDigest);

  // Window geometry resized -> window_geometry_mismatch
  const fpResized = makeTestFingerprint({ displayWidth: 1600, displayHeight: 900, winW: 1600, winH: 900 });
  const diffGeo = compareSessionFingerprints(fpA, fpResized);
  assert.equal(diffGeo.match, false);
  assert.equal(diffGeo.reason, 'window_geometry_mismatch');
});

test('write tools gate: MCP_ALLOW_WRITE=0 exposes only read-only tools and rejects write tools', async () => {
  const srv = await buildMockMcpServer({ allowWrite: false });
  const rpc = async (id: number, method: string, params?: Record<string, unknown>) => {
    const res = await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
    });
    assert.equal(res.status, 200);
    return JSON.parse(res.body);
  };
  try {
    const list = await rpc(1, 'tools/list');
    assert.equal(list.result.tools.length, 11);
    for (const writeTool of MCP_WRITE_TOOLS) {
      const res = await rpc(2, 'tools/call', { name: writeTool.name, arguments: {} });
      assert.equal(res.result.isError, true);
      assert.equal(JSON.parse(res.result.content[0].text).error, 'unknown_tool');
    }
  } finally {
    await srv.close();
  }
});

test('open chat title preserves a numeric suffix in the name and only accepts a verified member count', () => {
  assert.equal(matchesOpenChatTitle('项目组(12)（430）', '项目\u3000组(12)', 'group', 430), true);
  assert.equal(matchesOpenChatTitle('项目组(430)', '项目组(12)', 'group', 430), false);
  assert.equal(matchesOpenChatTitle('项目组(12)(430)', '项目组(12)', 'group', null), false);
  assert.equal(matchesOpenChatTitle('项目组(12)(430)', '项目组(12)', 'group', 429), false);
  assert.equal(matchesOpenChatTitle('项目组(12)(430)', '项目组(12)', 'contact', 430), false);
  assert.equal(matchesOpenChatTitle('项目组\u200b(12)(430)', '项目组(12)', 'group', 430), false);
});

const queueInstance = { instance_id: RUNNING_INST.id };

async function mcpCall(url: string, name: string, args: object) {
  const res = await rawHttp(`${url}/mcp`, { method: 'POST', headers: MCP_HEADERS,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  assert.equal(res.status, 200);
  return textBlock(JSON.parse(res.body));
}

async function waitForJob(url: string, jobId: string) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const body = await mcpCall(url, 'woc_queue_status', { ...queueInstance, job_id: jobId });
    if (body.state !== 'queued' && body.state !== 'running') return body;
    await delay(5);
  }
  assert.fail(`Job ${jobId} did not reach a terminal state`);
}

const ocrRow = (text: string, box: OcrLine['box']): OcrLine => ({ text, box, score: .99 });

function testChat(capture: OpenChatDeps['capture']): OpenChatDeps {
  return {
    capture,
    lookup: async () => ({ ok: true, name: '项目组', kind: 'group', member_count: 430 }),
    search: async () => ({ main: '10485776', id: '444', display: ':1',
      rect: { x: 73, y: 72, width: 425, height: 162 }, png: makeTestPng(425, 162) }),
    click: async () => {}, dismiss: async () => {},
    ocr: async (png, crop) => crop ? [ocrRow('项目组', [7, 5, 90, 26])]
      : parsePngDimensions(png).width === 425
        ? [ocrRow('群聊', [9, 31, 38, 48]), ocrRow('项目组', [55, 115, 139, 135])]
        : [ocrRow('项目组(430)', [10, 5, 110, 21])],
  };
}

function queueDeps(openChatDeps: OpenChatDeps): Partial<McpDeps> {
  return { allowWrite: true, allowDbRead: true, openChatDeps, activeVncViewerCount: () => 0,
    getControlLock: () => ({ active: false, holder: null, ageMs: null }),
    prepareQueueDesktop: async () => {}, checkQueueDesktop: async () => {}, sleep: async () => {},
    rateLimits: { sendMinIntervalMs: 0, sendMaxPerWindow: 10 } };
}

test('open chat skips search when the target chat is already open', async () => {
  const fp = makeTestFingerprint();
  let searched = 0;
  const deps: OpenChatDeps = {
    capture: async () => fp,
    ocr: async () => [ocrRow('项目组(430)', [10, 5, 110, 21])],
    lookup: async () => ({ ok: true, name: '项目组', kind: 'group', member_count: 430 }),
    search: async () => { searched += 1; throw new Error('search must not run'); },
    click: async () => { throw new Error('click must not run'); },
    dismiss: async () => {},
  };
  const result = await openChat(RUNNING_INST, '123@chatroom', deps, () => false, true);
  assert.equal(result.ok, true);
  assert.equal(searched, 0);
});

test('open chat through MCP returns a digest only for a unique match and verified title', async () => {
  const fp = makeTestFingerprint(); // Opening must leave a nonempty composer alone.
  const row = (text: string, box: OcrLine['box']): OcrLine => ({ text, box, score: .99 });
  let mode: 'one' | 'many' | 'zero' | 'wrong-title' | 'human' | 'focus-before-click' | 'focus-after-click' | 'dismiss-failed' = 'one';
  let clicks = 0;
  let viewers = 0;
  const srv = await buildMockMcpServer({
    ...queueDeps(testChat(async () => fp)),
    withInputLock: async (_inst, work) => work(), activeVncViewerCount: () => viewers,
    clearInputInInstance: async () => assert.fail('opening a chat must not clear its draft'),
    getControlLock: () => ({ active: false, holder: null, ageMs: null }),
    openChatDeps: {
      lookup: async () => ({ ok: true, name: '项目组 3群', kind: 'group', member_count: 430 }),
      search: async () => {
        if (mode === 'focus-before-click' || mode === 'focus-after-click') {
          throw new InputCommandError('focus_mismatch', mode === 'focus-before-click' ? 'no' : 'unknown', 'focus changed');
        }
        return { main: fp.wechatWindow.id, id: '444', display: ':1',
          rect: { x: 73, y: 72, width: 425, height: 162 }, png: makeTestPng(425, 162) };
      },
      click: async (_inst, _popup, point) => { assert.deepEqual(point, { x: 97, y: 125 }); clicks++; },
      dismiss: async () => {
        if (mode === 'dismiss-failed') throw new InputCommandError('focus_mismatch', 'no', 'popup still open');
      },
      capture: async () => fp,
      ocr: async (png, crop) => {
        if (crop) {
          assert.deepEqual(crop, { x: 48, y: 109, width: 377, height: 32 });
          if (mode === 'human') viewers = 1;
          return [row('项目组3群', [7, 5, 90, 26])];
        }
        if (parsePngDimensions(png).width !== 425) return [row(mode === 'wrong-title' ? '项目组2群(430)' : '项目组3群(430)', [10, 5, 110, 21])];
        const lines = [row('搜索网络结果', [30, 5, 112, 23])];
        if (mode !== 'zero') lines.push(row('群聊', [9, 31, 38, 48]), row('项目组3群', [55, 115, 139, 135]));
        if (mode === 'many' || mode === 'dismiss-failed') lines.push(row('项目组2群', [55, 63, 139, 83]));
        return lines;
      },
    },
  });
  try {
    for (const [sample, error, state] of [
      ['focus-before-click', 'focus_mismatch', 'failed'], ['one', null, 'opened'],
      ['many', 'ambiguous_chat', 'failed'], ['zero', 'chat_not_found', 'failed'],
      ['focus-after-click', 'focus_mismatch', 'blocked'], ['dismiss-failed', 'ambiguous_chat', 'blocked'],
      ['wrong-title', 'opened_title_mismatch', 'blocked'], ['human', 'human_in_control', 'blocked'],
    ] as const) {
      mode = sample;
      const before = clicks;
      const started = await mcpCall(srv.url, 'woc_open_chat', { ...queueInstance, username: '123@chatroom' });
      assert.equal(started.state, 'queued');
      const status = await waitForJob(srv.url, started.job_id);
      assert.equal(status.state, state, JSON.stringify(status));
      assert.equal(status.paused, state === 'blocked');
      assert.equal(status.error ?? null, error);
      assert.equal(status.header_digest, error ? undefined : fp.headerDigest);
      assert.equal(clicks - before, sample === 'one' || sample === 'wrong-title' ? 1 : 0);
      if (status.paused) {
        viewers = 0;
        assert.equal((await mcpCall(srv.url, 'woc_queue_resume', { ...queueInstance, blocked_job_id: status.job_id })).paused, false);
      }
    }
  } finally {
    await srv.close();
  }
});

test('open chat counts only visible candidates of the target type before matching names', async () => {
  const fp = makeTestFingerprint();
  const handlers = testChat(async () => fp);
  const contactHeader = ocrRow('联系人', [7, 3, 50, 27]);
  const contact = ocrRow('测试联系人', [53, 54, 95, 71]);
  const groupHeader = ocrRow('群聊', [8, 103, 39, 122]);
  const group = ocrRow('测试群', [52, 138, 115, 159]);
  const anotherGroup = ocrRow('其他群', [50, 204, 110, 221]);
  const chatHistory = ocrRow('聊天记录', [10, 363, 62, 379]);
  let kind: 'contact' | 'group' = 'contact';
  let rows: OcrLine[] = [];
  const clicks: { x: number; y: number }[] = [];
  handlers.lookup = async () => ({ ok: true, kind, name: kind === 'contact' ? '测试联系人' : '测试群' });
  handlers.search = async () => ({ main: fp.wechatWindow.id, id: '444', display: ':1',
    rect: { x: 73, y: 72, width: 425, height: 400 }, png: makeTestPng(425, 400) });
  handlers.ocr = async (png, crop) => !crop && parsePngDimensions(png).width === 425 ? rows
    : [ocrRow(kind === 'contact' ? '测试联系人' : '测试群', [5, 5, 65, 21])];
  handlers.click = async (_inst, _popup, point) => { clicks.push(point); };
  const srv = await buildMockMcpServer(queueDeps(handlers));
  try {
    for (const sample of [
      { kind: 'contact', rows: [contactHeader, contact, groupHeader, group, anotherGroup, chatHistory], point: { x: 74, y: 62 } },
      { kind: 'group', rows: [contactHeader, contact, groupHeader, group, chatHistory], point: { x: 83, y: 148 } },
      { kind: 'contact', rows: [groupHeader, group, chatHistory], error: 'chat_not_found' },
      { kind: 'contact', rows: [contactHeader, contact, ocrRow('Another', [53, 78, 95, 94]), groupHeader, group], error: 'ambiguous_chat' },
    ] as const) {
      kind = sample.kind;
      rows = [...sample.rows];
      const before = clicks.length;
      const job = await mcpCall(srv.url, 'woc_open_chat', { ...queueInstance, username: 'test-target' });
      const result = await waitForJob(srv.url, job.job_id);
      if ('point' in sample) {
        assert.equal(result.state, 'opened');
        assert.deepEqual(clicks.slice(before), [sample.point]);
      } else {
        assert.equal(result.error, sample.error);
        assert.equal(clicks.length, before);
      }
    }
  } finally {
    await srv.close();
  }
});

test('write click/scroll validate native coordinates, reject human control and block direct Send', async () => {
  let liveDisplayW = 1836;
  let liveDisplayH = 884;
  let viewers = 0;
  let controlActive = false;
  const clicks: ClickOptions[] = [];
  const scrolls: ScrollOptions[] = [];

  const srv = await buildMockMcpServer({
    allowWrite: true,
    activeVncViewerCount: () => viewers,
    getControlLock: () => (controlActive ? { active: true, holder: 'admin', ageMs: 500 } : { active: false, holder: null, ageMs: null }),
    wechatWindowInfo: async () => ({
      display: ':1',
      displayWidth: liveDisplayW,
      displayHeight: liveDisplayH,
      wechatWindow: { id: '10485776', x: 0, y: 0, width: liveDisplayW, height: liveDisplayH, title: '微信' },
    }),
    clickInInstance: async (_inst, opts) => {
      clicks.push(opts);
      return { displayWidth: liveDisplayW, displayHeight: liveDisplayH };
    },
    scrollInInstance: async (_inst, opts) => {
      scrolls.push(opts);
      return { displayWidth: liveDisplayW, displayHeight: liveDisplayH };
    },
  });

  const rpc = async (id: number, method: string, params?: Record<string, unknown>) => {
    const res = await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store, max-age=0');
    return JSON.parse(res.body);
  };

  try {
    const list = await rpc(1, 'tools/list');
    const byName = new Map<string, any>(list.result.tools.map((t: any) => [t.name, t]));
    assert.equal(byName.get('woc_click').annotations.destructiveHint, true);
    assert.equal(byName.get('woc_scroll').annotations.destructiveHint, false);
    assert.equal(byName.has('woc_queue_send'), false); // OCR and database access not enabled.

    // 2. woc_click: happy path, send_button_click_blocked, display_size_mismatch, out-of-bounds
    const clickOk = await rpc(2, 'tools/call', {
      name: 'woc_click',
      arguments: { instance_id: RUNNING_INST.id, x: 500, y: 300, display_width: 1836, display_height: 884, button: 'right', double_click: true },
    });
    assert.equal(JSON.parse(clickOk.result.content[0].text).ok, true);
    assert.equal(clicks.length, 1);
    assert.equal(clicks[0].button, 'right');
    assert.equal(clicks[0].doubleClick, true);

    const clickSendBlocked = await rpc(201, 'tools/call', {
      name: 'woc_click',
      arguments: { instance_id: RUNNING_INST.id, x: 1750, y: 850, display_width: 1836, display_height: 884 },
    });
    assert.equal(JSON.parse(clickSendBlocked.result.content[0].text).error, 'send_button_click_blocked');
    assert.equal(clicks.length, 1);

    const clickMismatch = await rpc(3, 'tools/call', {
      name: 'woc_click',
      arguments: { instance_id: RUNNING_INST.id, x: 500, y: 300, display_width: 1280, display_height: 720 },
    });
    const clickMismatchBody = JSON.parse(clickMismatch.result.content[0].text);
    assert.equal(clickMismatchBody.error, 'display_size_mismatch');
    assert.equal(clickMismatchBody.actual_display_width, 1836);
    assert.equal(clicks.length, 1);

    const clickOob = await rpc(4, 'tools/call', {
      name: 'woc_click',
      arguments: { instance_id: RUNNING_INST.id, x: 1836, y: 100, display_width: 1836, display_height: 884 },
    });
    assert.equal(JSON.parse(clickOob.result.content[0].text).error, 'coordinates_out_of_bounds');
    assert.equal(clicks.length, 1);

    // 3. woc_scroll: happy path, display_size_mismatch, out-of-bounds
    const scrollOk = await rpc(5, 'tools/call', {
      name: 'woc_scroll',
      arguments: { instance_id: RUNNING_INST.id, x: 800, y: 400, display_width: 1836, display_height: 884, direction: 'down', clicks: 5 },
    });
    assert.equal(JSON.parse(scrollOk.result.content[0].text).ok, true);
    assert.equal(scrolls.length, 1);
    assert.equal(scrolls[0].direction, 'down');
    assert.equal(scrolls[0].clicks, 5);

    const scrollMismatch = await rpc(6, 'tools/call', {
      name: 'woc_scroll',
      arguments: { instance_id: RUNNING_INST.id, x: 800, y: 400, display_width: 1000, display_height: 600, direction: 'up' },
    });
    assert.equal(JSON.parse(scrollMismatch.result.content[0].text).error, 'display_size_mismatch');

    const scrollOob = await rpc(7, 'tools/call', {
      name: 'woc_scroll',
      arguments: { instance_id: RUNNING_INST.id, x: -5, y: 400, display_width: 1836, display_height: 884, direction: 'up' },
    });
    assert.equal(JSON.parse(scrollOob.result.content[0].text).error, 'coordinates_out_of_bounds');

    // 4. human_in_control guard (both controlHolders AND activeVncViewerCount > 0)
    controlActive = true;
    const lockBlocked = await rpc(8, 'tools/call', {
      name: 'woc_click',
      arguments: { instance_id: RUNNING_INST.id, x: 100, y: 100, display_width: 1836, display_height: 884 },
    });
    assert.equal(JSON.parse(lockBlocked.result.content[0].text).error, 'human_in_control');
    controlActive = false;

    viewers = 1;
    const viewerBlocked = await rpc(9, 'tools/call', {
      name: 'woc_scroll',
      arguments: { ...queueInstance, x: 100, y: 100, display_width: 1836, display_height: 884, direction: 'down' },
    });
    assert.equal(JSON.parse(viewerBlocked.result.content[0].text).error, 'human_in_control');
  } finally {
    await srv.close();
  }
});

test('general write rate limiter enforces per-minute window', async () => {
  let fakeNow = 1_700_000_000_000;
  const srv = await buildMockMcpServer({
    allowWrite: true,
    now: () => fakeNow,
    rateLimits: { writeWindowMs: 60_000, writeMaxPerWindow: 2 },
    activeVncViewerCount: () => 0,
    getControlLock: () => ({ active: false, holder: null, ageMs: null }),
    clickInInstance: async () => ({ displayWidth: 1836, displayHeight: 884 }),
  });
  const callClick = async (id: number) => {
    const res = await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
          name: 'woc_click',
          arguments: { instance_id: RUNNING_INST.id, x: 100, y: 100, display_width: 1836, display_height: 884 },
        },
      }),
    });
    return JSON.parse(JSON.parse(res.body).result.content[0].text);
  };
  try {
    assert.equal((await callClick(1)).ok, true);
    assert.equal((await callClick(2)).ok, true);
    const third = await callClick(3);
    assert.equal(third.error, 'rate_limited');
    assert.equal(third.limit_scope, 'write');
    assert.ok(third.retry_after_ms > 0);
    // Advance past window -> allowed again
    fakeNow += 60_001;
    assert.equal((await callClick(4)).ok, true);
  } finally {
    await srv.close();
  }
});

test('queued send keeps open, cleanup, paste, verification and trigger under one lock; uncertain send pauses FIFO', async () => {
  const clean = makeTestFingerprint({ editorGray: emptyEditorGray() });
  const staged = makeTestFingerprint();
  const calls: string[] = [];
  let frame = staged;
  let held = false;
  let attempts = 0;
  let viewers = 0;
  let opened = false;
  const capture = async () => { assert.equal(held, true); return frame; };
  const handlers = testChat(capture);
  const baseOcr = handlers.ocr;
  // 发送前桌面停在别的会话，逼它走搜索/点击；点开后才允许快速路径匹配。
  handlers.ocr = async (png, crop) => {
    if (!opened && !crop && parsePngDimensions(png).width !== 425) return [ocrRow('别的群(1)', [10, 5, 110, 21])];
    return baseOcr(png, crop);
  };
  handlers.click = async () => { assert.equal(held, true); opened = true; calls.push('open'); };
  const srv = await buildMockMcpServer({
    ...queueDeps(handlers), activeVncViewerCount: () => viewers,
    withInputLock: async (_inst, run) => {
      assert.equal(held, false);
      held = true;
      try { return await run(); } finally { held = false; }
    },
    clearInputInInstance: async () => { assert.equal(held, true); frame = clean; calls.push('clear'); },
    pasteDraftInInstance: async (_inst, text) => { assert.equal(held, true); frame = staged; calls.push(text); },
    sendReturnInInstance: async () => {
      assert.equal(held, true);
      calls.push('return');
      if (++attempts > 1) frame = clean;
    },
  });
  const call = (name: string, args: object) => mcpCall(srv.url, name, { ...queueInstance, ...args });
  const send = (text: string) => call('woc_queue_send', { username: 'test@chatroom', kind: 'text', text });
  try {
    const first = await send('unconfirmed text');
    const blocked = await waitForJob(srv.url, first.job_id);
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.error, 'send_unconfirmed');
    assert.equal(blocked.dispatched, true);
    assert.deepEqual(calls, ['open', 'clear', 'unconfirmed text', 'return']);

    const second = await send('canceled text');
    const third = await send('remaining text');
    const status = await call('woc_queue_status', {});
    assert.equal(status.blocked_job_id, first.job_id);
    assert.equal(status.blocked_reason, 'send_unconfirmed');
    assert.deepEqual(status.queued_job_ids, [second.job_id, third.job_id]);
    assert.equal((await call('woc_queue_cancel', { job_id: second.job_id })).state, 'canceled');
    assert.equal((await call('woc_queue_resume', { blocked_job_id: third.job_id })).error, 'blocked_job_id_mismatch');
    viewers = 1;
    assert.equal((await call('woc_queue_resume', { blocked_job_id: first.job_id })).error, 'human_in_control');
    viewers = 0;
    assert.equal((await call('woc_queue_resume', { blocked_job_id: first.job_id })).paused, false);
    const sent = await waitForJob(srv.url, third.job_id);
    assert.equal(sent.state, 'sent');
    assert.equal(sent.send_verified, true);
    assert.deepEqual(calls, ['open', 'clear', 'unconfirmed text', 'return', 'clear', 'remaining text', 'return']);
    assert.equal((await call('woc_queue_status', { job_id: first.job_id })).state, 'blocked');
    assert.ok(!srv.logs.join('\n').includes('unconfirmed text'));
  } finally {
    await srv.close();
  }
});

test('transient desktop precondition failure retries without pausing the queue', async () => {
  const fp = makeTestFingerprint();
  let prepareAttempts = 0;
  let cleared = 0;
  const handlers = testChat(async () => fp);
  const srv = await buildMockMcpServer({
    ...queueDeps(handlers),
    prepareQueueDesktop: async () => {
      prepareAttempts += 1;
      throw new InputCommandError('input_precondition_failed', 'no', '微信主窗口未就绪');
    },
    clearInputInInstance: async () => { cleared += 1; },
  });
  const call = (name: string, args: object) => mcpCall(srv.url, name, { ...queueInstance, ...args });
  try {
    const queued = await call('woc_queue_send', { username: 'test@chatroom', kind: 'text', text: 'hello' });
    assert.equal(queued.state, 'queued');
    let status: any;
    for (let attempt = 0; attempt < 80; attempt++) {
      status = await call('woc_queue_status', { job_id: queued.job_id });
      if (status.wait_reason === 'desktop_not_ready') break;
      await delay(5);
    }
    assert.equal(status.state, 'queued', JSON.stringify(status));
    assert.equal(status.wait_reason, 'desktop_not_ready');
    assert.equal(status.paused, false);
    assert.equal(prepareAttempts, 1);
    assert.equal(cleared, 0);
    const canceled = await call('woc_queue_cancel', { job_id: queued.job_id });
    assert.equal(canceled.state, 'canceled');
  } finally {
    await srv.close();
  }
});

test('queued image validates MIME, stages once and stops if a human arrives before Return', async () => {
  const clean = makeTestFingerprint({ editorGray: emptyEditorGray() });
  const staged = makeTestFingerprint();
  const png = makeTestPng(1, 1);
  let frame = staged;
  let viewers = 0;
  let pasted = 0;
  let returns = 0;
  let opened = false;
  const calls: string[] = [];
  const handlers = testChat(async () => frame);
  const baseOcr = handlers.ocr;
  handlers.ocr = async (png, crop) => {
    if (!opened && !crop && parsePngDimensions(png).width !== 425) return [ocrRow('别的群(1)', [10, 5, 110, 21])];
    return baseOcr(png, crop);
  };
  handlers.click = async () => { opened = true; calls.push('open'); };
  const srv = await buildMockMcpServer({
    ...queueDeps(handlers), activeVncViewerCount: () => viewers,
    clearInputInInstance: async () => { calls.push('clear'); frame = clean; },
    pasteDraftImageInInstance: async (_inst, mime, content) => {
      assert.equal(mime, 'image/png');
      assert.deepEqual(content, png);
      pasted++;
      calls.push('paste');
      frame = staged;
      viewers = 1;
    },
    sendReturnInInstance: async () => { returns++; },
  });
  const args = { ...queueInstance, username: 'wxid_test', kind: 'image', image_base64: png.toString('base64') };
  try {
    const invalid = await mcpCall(srv.url, 'woc_queue_send', { ...args, mime_type: 'image/jpeg' });
    assert.match(invalid.error, /signature/);
    const image = await mcpCall(srv.url, 'woc_queue_send', { ...args, mime_type: 'image/png' });
    const blocked = await waitForJob(srv.url, image.job_id);
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.error, 'human_in_control');
    assert.equal(blocked.dispatched, 'no');
    assert.equal(pasted, 1);
    assert.equal(returns, 0);
    assert.deepEqual(calls, ['open', 'clear', 'paste']);
  } finally {
    await srv.close();
  }
});

test('queued image pauses without pasting if the target draft was not cleared', async () => {
  const draft = makeTestFingerprint();
  const srv = await buildMockMcpServer({
    ...queueDeps(testChat(async () => draft)),
    clearInputInInstance: async () => {}, // The desktop still shows the draft after clearing.
    pasteDraftImageInInstance: async () => assert.fail('must not paste into an uncleared composer'),
    sendReturnInInstance: async () => assert.fail('must not send an uncleared draft'),
  });
  try {
    const job = await mcpCall(srv.url, 'woc_queue_send', {
      ...queueInstance, username: 'wxid_test', kind: 'image',
      image_base64: makeTestPng(1, 1).toString('base64'), mime_type: 'image/png',
    });
    const status = await waitForJob(srv.url, job.job_id);
    assert.equal(status.state, 'blocked');
    assert.equal(status.error, 'editor_cleanup_unconfirmed');
  } finally {
    await srv.close();
  }
});

test('MCP_EDITOR_MAX_DIFF_PIXELS parsing accepts only a bounded non-negative integer', () => {
  assert.equal(parseEditorMaxDiffEnv(undefined), undefined);
  assert.equal(parseEditorMaxDiffEnv('  '), undefined);
  assert.equal(parseEditorMaxDiffEnv('0'), 0);
  assert.equal(parseEditorMaxDiffEnv(' 12 '), 12);
  for (const bad of ['-1', '4.5', 'abc', '1e3', '100001', '9999999']) assert.equal(parseEditorMaxDiffEnv(bad), 'invalid');
});

test('real panel boot: queue requires DB access and OCR; legacy write tools are gone', { timeout: 20000 }, async () => {
  await withBootedPanel({ MCP_AUTH_TOKEN: TEST_TOKEN, MCP_ALLOW_WRITE: '1', MCP_ALLOW_DB_READ: undefined, MCP_CHAT_OCR_URL: undefined }, async (url) => {
    const listRes = await rawHttp(`${url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers['cache-control'], 'no-store, max-age=0');
    const { result: { tools } } = JSON.parse(listRes.body) as { result: { tools: { name: string }[] } };
    const names = tools.map((tool) => tool.name);
    assert.ok(names.includes('woc_click'));
    assert.ok(!names.includes('woc_queue_send'));
    for (const name of ['woc_open_chat_status', 'woc_session_header', 'woc_draft_reply', 'woc_draft_image', 'woc_confirm_send',
      'woc_discard_draft', 'woc_send_message', 'woc_send_image', 'woc_send_video']) {
      assert.ok(!names.includes(name), name);
      assert.equal((await mcpCall(url, name, {})).error, 'unknown_tool');
    }
  });
});

// ---------- JSON-RPC layer (no SDK): the subset of Streamable HTTP this endpoint speaks ----------

test('JSON-RPC layer: version negotiation, notifications, ping, and protocol errors', async () => {
  const srv = await buildMockMcpServer();
  const post = (body: unknown) =>
    rawHttp(`${srv.url}/mcp`, { method: 'POST', headers: MCP_HEADERS, body: typeof body === 'string' ? body : JSON.stringify(body) });
  try {
    // A supported requested revision is echoed; an unknown one is answered with the newest supported revision
    for (const [requested, expected] of [
      ['2025-06-18', '2025-06-18'],
      ['2024-11-05', '2024-11-05'],
      ['1999-01-01', '2025-11-25'],
      [undefined, '2025-11-25'],
    ] as const) {
      const res = await post({ jsonrpc: '2.0', id: 'init-1', method: 'initialize', params: { protocolVersion: requested, capabilities: {}, clientInfo: { name: 't', version: '1' } } });
      assert.equal(res.status, 200);
      assert.match(String(res.headers['content-type']), /application\/json/);
      const body = JSON.parse(res.body);
      assert.equal(body.id, 'init-1'); // string ids are echoed verbatim
      assert.equal(body.result.protocolVersion, expected);
      assert.deepEqual(body.result.capabilities, { tools: {} });
      assert.deepEqual(body.result.serverInfo, { name: 'woc-panel-mcp', version: 'v9.9.9-test' });
      assert.match(body.result.instructions, /Read-only MCP server/);
    }

    // Notifications and client responses are accepted without a body
    const notified = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notified.status, 202);
    assert.equal(notified.body, '');
    assert.equal((await post({ jsonrpc: '2.0', id: 7, result: {} })).status, 202);

    // ping
    assert.deepEqual(JSON.parse((await post({ jsonrpc: '2.0', id: 2, method: 'ping' })).body), { jsonrpc: '2.0', id: 2, result: {} });

    // Unknown method / bad params are JSON-RPC errors on HTTP 200
    const unknown = await post({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
    assert.equal(unknown.status, 200);
    assert.equal(JSON.parse(unknown.body).error.code, -32601);
    assert.equal(JSON.parse(unknown.body).id, 3);
    const noName = JSON.parse((await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { arguments: {} } })).body);
    assert.equal(noName.error.code, -32602);

    // Malformed envelopes are rejected before any tool code runs
    const noVersion = await post({ id: 5, method: 'tools/list' });
    assert.equal(noVersion.status, 400);
    assert.equal(JSON.parse(noVersion.body).error.code, -32600);
    assert.equal((await post({ jsonrpc: '2.0', id: 6 })).status, 400);
    assert.equal((await post([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }])).status, 400); // batches are not supported
    assert.equal((await post('{not json')).status, 400);
    const big = await post({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'woc_health', arguments: { pad: 'x'.repeat(300 * 1024) } } });
    assert.equal(big.status, 413);
    assert.deepEqual(srv.called, []);
  } finally {
    await srv.close();
  }
});

test('chat tools refuse non-WeChat instances with unsupported_app; click/scroll stay generic', async () => {
  const BROWSER_INST: Instance = { ...RUNNING_INST, id: 'c0ffee1234', name: 'Browser', appType: 'chromium', containerName: 'woc-wx-c0ffee1234' };
  const dispatched: string[] = [];
  const srv = await buildMockMcpServer({
    ...queueDeps(testChat(async () => makeTestFingerprint())),
    listInstances: () => [BROWSER_INST],
    findInstance: (id) => (id === BROWSER_INST.id ? BROWSER_INST : undefined),
    instanceRuntime: async () => 'running',
    activeVncViewerCount: () => 0,
    getControlLock: () => ({ active: false, holder: null, ageMs: null }),
    wechatWindowInfo: async () => ({ display: ':1', displayWidth: 1280, displayHeight: 720, wechatWindow: null }),
    clickInInstance: async () => { dispatched.push('click'); return { displayWidth: 1280, displayHeight: 720 }; },
    scrollInInstance: async () => { dispatched.push('scroll'); return { displayWidth: 1280, displayHeight: 720 }; },
  });
  let nextId = 1;
  const call = async (name: string, args: Record<string, unknown>) =>
    textBlock(JSON.parse((await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }),
    })).body));
  try {
    for (const [name, args] of [
      ['woc_open_chat', { username: 'wxid_test' }],
      ['woc_queue_send', { username: 'wxid_test', kind: 'text', text: 'hello' }],
      ['woc_queue_status', {}],
      ['woc_prepare_file', { path: '/config/Desktop/clip.mp4' }],
    ] as const) {
      const res = await call(name, { instance_id: BROWSER_INST.id, ...args });
      assert.equal(res.error, 'unsupported_app', name);
      assert.equal(res.app_type, 'chromium');
    }
    assert.deepEqual(dispatched, []);
    const dims = { display_width: 1280, display_height: 720 };
    assert.equal((await call('woc_click', { instance_id: BROWSER_INST.id, x: 1200, y: 700, ...dims })).ok, true); // no WeChat window -> no send-button zone
    assert.equal((await call('woc_scroll', { instance_id: BROWSER_INST.id, x: 600, y: 300, ...dims, direction: 'down' })).ok, true);
    assert.deepEqual(dispatched, ['click', 'scroll']);
    assert.ok(srv.logs.some((l) => l.includes('"error":"unsupported_app"')));
  } finally {
    await srv.close();
  }
});


test('woc_read_clipboard_image: returns full PNG image, handles stopped instance and empty clipboard', async () => {
  const png = makeTestPng(320, 240);
  let empty = false;
  const srv = await buildMockMcpServer({
    readClipboardImage: async () => {
      if (empty) throw new Error('应用剪贴板里没有图片：请先在应用里右键图片「复制」');
      return png;
    },
  });
  const call = async (id: number, instance_id: string) => {
    const res = await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'woc_read_clipboard_image', arguments: { instance_id } } }),
    });
    assert.equal(res.status, 200);
    return JSON.parse(res.body);
  };
  try {
    const ok = await call(1, RUNNING_INST.id);
    assert.equal(ok.result.content[0].type, 'image');
    assert.equal(ok.result.content[0].mimeType, 'image/png');
    assert.equal(ok.result.content[0].data, png.toString('base64'));
    const meta = JSON.parse(ok.result.content[1].text);
    assert.equal(meta.ok, true);
    assert.equal(meta.width, 320);
    assert.equal(meta.height, 240);
    assert.equal(meta.bytes, png.length);

    const stopped = await call(2, STOPPED_INST.id);
    assert.equal(JSON.parse(stopped.result.content[0].text).error, 'instance_stopped');

    empty = true;
    const noImg = await call(3, RUNNING_INST.id);
    assert.equal(JSON.parse(noImg.result.content[0].text).error, 'no_clipboard_image');
  } finally {
    await srv.close();
  }
});

test('woc_read_clipboard_text: returns UTF-8 text with truncation metadata, handles stopped/empty, never logs content', async () => {
  const secretText = 'CONFIDENTIAL_CLIPBOARD_MESSAGE_你好_😀';
  const logs: string[] = [];
  let mode: 'ok' | 'truncated' | 'empty' = 'ok';
  const srv = await buildMockMcpServer({
    readClipboardText: async () => {
      if (mode === 'empty') throw new Error('应用剪贴板里没有文本：请先在应用里复制文字');
      return {
        text: secretText,
        bytes: Buffer.byteLength(secretText, 'utf8'),
        truncated: mode === 'truncated',
        maxBytes: 64 * 1024,
      };
    },
    log: (line) => logs.push(line),
  });
  const call = async (id: number, instance_id: string) => {
    const res = await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'woc_read_clipboard_text', arguments: { instance_id } } }),
    });
    assert.equal(res.status, 200);
    return JSON.parse(res.body);
  };
  try {
    const ok = await call(1, RUNNING_INST.id);
    const meta = JSON.parse(ok.result.content[0].text);
    assert.equal(meta.ok, true);
    assert.equal(meta.text, secretText);
    assert.equal(meta.truncated, false);
    assert.equal(meta.max_bytes, 64 * 1024);

    mode = 'truncated';
    const tr = JSON.parse((await call(2, RUNNING_INST.id)).result.content[0].text);
    assert.equal(tr.ok, true);
    assert.equal(tr.truncated, true);

    const stopped = JSON.parse((await call(3, STOPPED_INST.id)).result.content[0].text);
    assert.equal(stopped.error, 'instance_stopped');

    mode = 'empty';
    const empty = JSON.parse((await call(4, RUNNING_INST.id)).result.content[0].text);
    assert.equal(empty.error, 'no_clipboard_text');

    assert.ok(logs.every((l) => !l.includes(secretText)));
  } finally {
    await srv.close();
  }
});

test('woc_list_videos and woc_inspect_video: keyframes, thumbnail fallback, WeChat-only gate, validation, privacy', async () => {
  const chromeInst: Instance = { ...RUNNING_INST, id: 'c1c2c3c4c5', name: 'Browser', appType: 'chromium' };
  const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const logs: string[] = [];
  let mode: 'original' | 'thumb' | 'not_found' | 'invalid' = 'original';

  const srv = await buildMockMcpServer({
    listInstances: () => [RUNNING_INST, STOPPED_INST, chromeInst],
    findInstance: (id) => [RUNNING_INST, STOPPED_INST, chromeInst].find((i) => i.id === id),
    instanceRuntime: async (inst) => (inst.id === STOPPED_INST.id ? 'stopped' : 'running'),
    listWechatVideos: async (_inst, limit) => [
      {
        videoId: '2026-11/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        status: 'downloaded',
        sizeBytes: 123456,
        hasThumbnail: true,
        modifiedAt: '2026-11-01T12:00:00.000Z',
      },
    ].slice(0, limit ?? 20),
    inspectWechatVideo: async (_inst, opts) => {
      if (mode === 'not_found') throw new VideoInspectError('video_not_found', '未找到指定视频');
      if (mode === 'invalid') throw new VideoInspectError('invalid_video_id', 'video_id 格式非法');
      if (mode === 'thumb') {
        return {
          videoId: opts?.videoId ?? '2026-11/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          videoStatus: 'thumbnail_only',
          durationSec: null,
          width: null,
          height: null,
          sizeBytes: fakeJpg.length,
          modifiedAt: '2026-11-01T12:00:00.000Z',
          frames: [{ timestampSec: 0, jpeg: fakeJpg }],
          totalImageBytes: fakeJpg.length,
          truncatedFrames: false,
          durationMs: 12,
        };
      }
      return {
        videoId: opts?.videoId ?? '2026-11/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        videoStatus: 'original',
        durationSec: 7.5,
        width: 720,
        height: 1280,
        sizeBytes: 123456,
        modifiedAt: '2026-11-01T12:00:00.000Z',
        frames: [
          { timestampSec: 0.6, jpeg: fakeJpg },
          { timestampSec: 3.75, jpeg: fakeJpg },
          { timestampSec: 6.9, jpeg: fakeJpg },
        ],
        totalImageBytes: fakeJpg.length * 3,
        truncatedFrames: false,
        durationMs: 85,
      };
    },
    log: (line) => logs.push(line),
  });

  const call = async (id: number, name: string, args: Record<string, unknown>) => {
    const res = await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    return JSON.parse(res.body);
  };

  try {
    // 1. woc_list_videos on WeChat running instance
    const listed = JSON.parse((await call(1, 'woc_list_videos', { instance_id: RUNNING_INST.id, limit: 5 })).result.content[0].text);
    assert.equal(listed.ok, true);
    assert.equal(listed.count, 1);
    assert.equal(listed.videos[0].video_id, '2026-11/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(listed.videos[0].status, 'downloaded');

    // 2. Non-WeChat instance rejected with unsupported_app
    const listChrome = JSON.parse((await call(2, 'woc_list_videos', { instance_id: chromeInst.id })).result.content[0].text);
    assert.equal(listChrome.error, 'unsupported_app');
    const inspChrome = JSON.parse((await call(3, 'woc_inspect_video', { instance_id: chromeInst.id })).result.content[0].text);
    assert.equal(inspChrome.error, 'unsupported_app');

    // 3. Stopped instance rejected cleanly
    const listStopped = JSON.parse((await call(4, 'woc_list_videos', { instance_id: STOPPED_INST.id })).result.content[0].text);
    assert.equal(listStopped.error, 'instance_stopped');

    // 4. woc_inspect_video original returns 3 JPEG image blocks + metadata text block
    const inspOk = await call(5, 'woc_inspect_video', { instance_id: RUNNING_INST.id, frames: 3, max_width: 720 });
    assert.equal(inspOk.result.content.length, 4);
    assert.equal(inspOk.result.content[0].type, 'image');
    assert.equal(inspOk.result.content[0].mimeType, 'image/jpeg');
    assert.equal(inspOk.result.content[0].data, fakeJpg.toString('base64'));
    const inspMeta = JSON.parse(inspOk.result.content[3].text);
    assert.equal(inspMeta.ok, true);
    assert.equal(inspMeta.video_status, 'original');
    assert.equal(inspMeta.frames_returned, 3);
    assert.deepEqual(inspMeta.frame_timestamps_sec, [0.6, 3.75, 6.9]);

    // 5. Thumbnail-only fallback includes hint
    mode = 'thumb';
    const inspThumb = await call(6, 'woc_inspect_video', { instance_id: RUNNING_INST.id });
    assert.equal(inspThumb.result.content.length, 2);
    const thumbMeta = JSON.parse(inspThumb.result.content[1].text);
    assert.equal(thumbMeta.video_status, 'thumbnail_only');
    assert.match(thumbMeta.hint, /Play the video/);

    // 6. video_not_found & invalid_video_id & out-of-range frames
    mode = 'not_found';
    const notFound = await call(7, 'woc_inspect_video', { instance_id: RUNNING_INST.id });
    assert.equal(JSON.parse(notFound.result.content[0].text).error, 'video_not_found');
    assert.notEqual(notFound.result.isError, true);

    mode = 'invalid';
    const badId = await call(8, 'woc_inspect_video', { instance_id: RUNNING_INST.id, video_id: '../bad' });
    assert.equal(badId.result.isError, true);
    assert.equal(JSON.parse(badId.result.content[0].text).error, 'invalid_video_id');

    const badFrames = await call(9, 'woc_inspect_video', { instance_id: RUNNING_INST.id, frames: 99 });
    assert.equal(badFrames.result.isError, true);

    assert.ok(logs.every((l) => !l.includes(fakeJpg.toString('base64'))));
  } finally {
    await srv.close();
  }
});


test('media URL guard rejects private/link-local targets', () => {
  assert.equal(isBlockedAddress('127.0.0.1', false), true);
  assert.equal(isBlockedAddress('10.1.2.3', false), true);
  assert.equal(isBlockedAddress('10.1.2.3', true), false);
  assert.equal(isBlockedAddress('192.168.1.5', false), true);
  assert.equal(isBlockedAddress('169.254.169.254', false), true);
  assert.equal(isBlockedAddress('169.254.169.254', true), true); // metadata 永远拒绝
  assert.equal(isBlockedAddress('8.8.8.8', false), false);
  assert.equal(isBlockedAddress('::1', false), true);
  assert.equal(isBlockedAddress('fd00::1', false), true);
});

test('woc_prepare_file + file_token: path source, single-use token, URL guard', async () => {
  const dispatched: VideoSendOptions[] = [];
  const empty = makeTestFingerprint({ editorGray: emptyEditorGray() });
  let frame = empty;
  let returns = 0;
  const srv = await buildMockMcpServer({
    ...queueDeps(testChat(async () => frame)),
    clearInputInInstance: async () => assert.fail('video must not clear a draft'),
    probeFileInInstance: async (_inst, opts) => ({
      resolvedPath: opts.path,
      name: 'clip.mp4',
      sizeBytes: 4321,
      sha256: 'b'.repeat(64),
      codec: 'h264',
      format: 'mov,mp4,m4a,3gp,3g2,mj2',
      durationSec: 3,
    }),
    stageVideoInInstance: async (_inst, opts) => {
      dispatched.push(opts);
      frame = makeTestFingerprint();
    },
    sendReturnInInstance: async () => { returns++; frame = empty; },
  });

  const call = async (id: number, name: string, args: Record<string, unknown>) => {
    const res = await rawHttp(`${srv.url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    return JSON.parse(res.body);
  };

  try {
    // 1. Prepare a path source.
    const prep = await call(1, 'woc_prepare_file', { instance_id: RUNNING_INST.id, path: '/config/Desktop/clip.mp4' });
    const prepPayload = JSON.parse(prep.result.content.find((c: any) => c.type === 'text').text);
    assert.equal(prepPayload.ok, true);
    assert.match(prepPayload.file_token, /^[a-f0-9]{32}$/);
    assert.equal(prepPayload.name, 'clip.mp4');
    assert.equal(prepPayload.size_bytes, 4321);

    const args = { ...queueInstance, username: 'wxid_test', kind: 'video', file_token: prepPayload.file_token };
    const first = await mcpCall(srv.url, 'woc_queue_send', { ...args, request_id: 'retry-key' });
    const duplicate = await mcpCall(srv.url, 'woc_queue_send', { ...args, request_id: 'retry-key' });
    assert.equal(duplicate.job_id, first.job_id);
    assert.equal(duplicate.duplicate, true);
    assert.equal((await mcpCall(srv.url, 'woc_queue_send', { ...args, username: 'different', request_id: 'retry-key' })).error, 'request_id_conflict');
    const status = await waitForJob(srv.url, first.job_id);
    assert.equal(status.state, 'dispatched');
    assert.equal(status.send_verified, false);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].path, '/config/Desktop/clip.mp4');
    assert.equal(returns, 1);
    assert.equal((await mcpCall(srv.url, 'woc_queue_send', args)).error, 'file_token_not_found');
    assert.match((await mcpCall(srv.url, 'woc_queue_send', { ...args, mechanism: 'dialog' })).error, /invalid_argument/);

    // 3. url + path together is rejected before any download.
    const both = await call(4, 'woc_prepare_file', {
      instance_id: RUNNING_INST.id,
      url: 'https://example.com/a.mp4',
      path: '/config/Desktop/clip.mp4',
    });
    assert.equal(both.result.isError, true);
    assert.match(JSON.parse(both.result.content[0].text).error, /invalid_argument/);

    // 4. Private URL is rejected by the real importer before connecting.
    const blocked = await call(5, 'woc_prepare_file', { instance_id: RUNNING_INST.id, url: 'http://127.0.0.1:9/v.mp4' });
    assert.equal(JSON.parse(blocked.result.content[0].text).error, 'url_blocked_address');

    // Generic file tokens cannot be queued as video.
    const prepTxt = await call(6, 'woc_prepare_file', { instance_id: RUNNING_INST.id, path: '/config/Desktop/notes.txt' });
    const txtPayload = JSON.parse(prepTxt.result.content.find((c: any) => c.type === 'text').text);
    assert.equal(txtPayload.kind, 'file');
    const sendTxt = await mcpCall(srv.url, 'woc_queue_send', { ...args, file_token: txtPayload.file_token });
    assert.equal(sendTxt.error, 'unsupported_video_content');

    frame = makeTestFingerprint();
    const withDraft = await mcpCall(srv.url, 'woc_queue_send', {
      ...queueInstance, username: 'wxid_test', kind: 'video', path: '/config/Desktop/clip.mp4',
    });
    const draftStatus = await waitForJob(srv.url, withDraft.job_id);
    assert.equal(draftStatus.state, 'blocked');
    assert.equal(draftStatus.error, 'existing_draft');
    assert.equal(dispatched.length, 1);
    assert.equal(returns, 1);
  } finally {
    await srv.close();
  }
});

test('db tools are hidden unless MCP_ALLOW_DB_READ=1 and respect MCP_DB_INSTANCES', async () => {
  const rpcFor = (url: string) => async (id: number, method: string, params?: Record<string, unknown>) => {
    const res = await rawHttp(`${url}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
    });
    assert.equal(res.status, 200, `Expected 200 for ${method}, got ${res.status}: ${res.body}`);
    return JSON.parse(res.body);
  };

  const off = await buildMockMcpServer({ allowDbRead: false });
  try {
    const rpc = rpcFor(off.url);
    const names = (await rpc(1, 'tools/list')).result.tools.map((t: any) => t.name);
    assert.ok(!names.includes('woc_list_chats'), 'db tools must not be listed when the switch is off');
    const call = await rpc(2, 'tools/call', { name: 'woc_list_chats', arguments: { instance_id: RUNNING_INST.id } });
    assert.equal(JSON.parse(call.result.content[0].text).error, 'unknown_tool');
  } finally {
    await off.close();
  }

  const prev = process.env.MCP_DB_INSTANCES;
  process.env.MCP_DB_INSTANCES = 'some-other-instance';
  const on = await buildMockMcpServer({ allowDbRead: true });
  try {
    const rpc = rpcFor(on.url);
    const names = (await rpc(1, 'tools/list')).result.tools.map((t: any) => t.name);
    assert.ok(names.includes('woc_list_chats'));
    const call = await rpc(2, 'tools/call', { name: 'woc_list_chats', arguments: { instance_id: RUNNING_INST.id } });
    assert.equal(JSON.parse(call.result.content[0].text).error, 'instance_forbidden');
  } finally {
    if (prev === undefined) delete process.env.MCP_DB_INSTANCES;
    else process.env.MCP_DB_INSTANCES = prev;
    await on.close();
  }
});

test('woc_get_media returns optional base64 and enforces the size limit', async () => {
  const meta = {
    ok: true, kind: 'image', variant: 'thumb', path: '/tmp/thumb.jpg',
    size: 5, mime: 'image/jpeg', file_md5: 'abc123', create_time: 1,
  };
  let returned: Buffer | null = Buffer.from('hello');
  let locateMeta: typeof meta = meta;
  const srv = await buildMockMcpServer({
    allowDbRead: true,
    mcpToken: TEST_TOKEN,
    locateMedia: async () => locateMeta,
    readMediaBytes: async () => returned,
  });
  try {
    const plain = await mcpCall(srv.url, 'woc_get_media', {
      instance_id: RUNNING_INST.id, chat: 'chat1', local_id: 42,
    });
    assert.equal(plain.ok, true);
    assert.equal(plain.base64, undefined);
    assert.match(String(plain.url), /\/api\/instances\/.+\/media\?id=/);

    const withB64 = await mcpCall(srv.url, 'woc_get_media', {
      instance_id: RUNNING_INST.id, chat: 'chat1', local_id: 42, base64: true,
    });
    assert.equal(withB64.ok, true);
    assert.equal(withB64.base64, Buffer.from('hello').toString('base64'));
    assert.equal(withB64.encoding, 'base64');
    assert.equal(withB64.bytes, 5);

    returned = null;
    const missing = await mcpCall(srv.url, 'woc_get_media', {
      instance_id: RUNNING_INST.id, chat: 'chat1', local_id: 42, base64: true,
    });
    assert.equal(missing.error, 'media_not_downloaded');

    locateMeta = { ...meta, size: 10 * 1024 * 1024 + 1 };
    const tooBig = await mcpCall(srv.url, 'woc_get_media', {
      instance_id: RUNNING_INST.id, chat: 'chat1', local_id: 42, base64: true,
    });
    assert.equal(tooBig.error, 'media_too_large');
  } finally {
    await srv.close();
  }
});

test('detectPaneFromStrip finds the list/chat separator from a vertical edge', () => {
  const w = 120;
  const h = 80;
  const gray = Buffer.alloc(w * h, 240);
  for (let r = 0; r < h; r++) {
    gray[r * w + 40] = 200;
    for (let c = 41; c < w; c++) gray[r * w + c] = 250;
  }
  const hit = detectPaneFromStrip(gray, w, h, 1000);
  assert.deepEqual(detectPaneFromStrip(gray, w, h, 1000, 800), hit);
  assert.deepEqual(hit, { x: 1041, confidence: 1 });

  const uniform = Buffer.alloc(w * h, 240);
  assert.equal(detectPaneFromStrip(uniform, w, h, 1000), null);

  // 只有几行有边的聊天内容不应被误判
  const sparse = Buffer.alloc(w * h, 240);
  for (let r = 0; r < 5; r++) sparse[r * w + 70] = 150;
  assert.equal(detectPaneFromStrip(sparse, w, h, 0), null);
});

test('scoped job view hides other sessions and queue position', () => {
  const foreign = {
    ok: true,
    job_id: 'a'.repeat(32),
    blocked_job_id: 'b'.repeat(32),
    paused: true,
    position: 2,
    wait_reason: 'rate_limited',
    retry_after_ms: 3000,
    state: 'queued',
  };
  const out = redactScopedJobView(foreign);
  assert.equal(out.blocked_job_id, null);
  assert.equal(out.paused, false);
  assert.equal(out.position, undefined);
  assert.equal(out.wait_reason, undefined);
  assert.equal(out.retry_after_ms, undefined);

  const own = redactScopedJobView({ ...foreign, blocked_job_id: foreign.job_id });
  assert.equal(own.blocked_job_id, foreign.job_id);
  assert.equal(own.paused, true);
  assert.equal(own.position, undefined);
});

// ---------- 会话级 scoped token ----------

function scopedHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
}

async function scopedRpc(url: string, token: string, method: string, params?: object) {
  const res = await rawHttp(`${url}/mcp`, {
    method: 'POST',
    headers: scopedHeaders(token),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: res.status, body: res.body ? JSON.parse(res.body) : null };
}

async function scopedCall(url: string, token: string, name: string, args: object) {
  const { status, body } = await scopedRpc(url, token, 'tools/call', { name, arguments: args });
  assert.equal(status, 200, JSON.stringify(body));
  return textBlock(body);
}

test('scoped observe token: tools filtered, params bound, gen bump revokes', async () => {
  const srv = await buildMockMcpServer({ allowDbRead: true });
  assert.ok(srv.agentSessions);
  try {
    const chat = 'test@chatroom';
    const created = srv.agentSessions.create({
      instance: RUNNING_INST.id,
      wxid: 'wxid_self',
      chat,
      mode: 'observe',
    });

    const list = await scopedRpc(srv.url, created.token, 'tools/list');
    assert.equal(list.status, 200);
    const names = list.body.result.tools.map((t: any) => t.name);
    for (const name of ['woc_get_messages', 'woc_search_messages', 'woc_get_chat_members', 'woc_get_media']) {
      assert.ok(names.includes(name), `${name} should be visible`);
    }
    for (const name of ['woc_queue_send', 'woc_queue_status', 'woc_open_chat', 'woc_screenshot']) {
      assert.equal(names.includes(name), false, `${name} must be hidden`);
    }

    const init = await scopedRpc(srv.url, created.token, 'initialize', { protocolVersion: 1 });
    assert.match(init.body.result.instructions, /Observe mode/);
    assert.ok(init.body.result.instructions.includes(chat));

    const wrongChat = await scopedCall(srv.url, created.token, 'woc_get_messages', {
      instance_id: RUNNING_INST.id,
      chat: 'other@chatroom',
    });
    assert.equal(wrongChat.error, 'scope_violation');

    const wrongAccount = await scopedCall(srv.url, created.token, 'woc_get_messages', {
      instance_id: RUNNING_INST.id,
      chat,
      account: 'wxid_other',
    });
    assert.equal(wrongAccount.error, 'scope_violation');

    const wrongInstance = await scopedCall(srv.url, created.token, 'woc_get_messages', {
      instance_id: STOPPED_INST.id,
      chat,
    });
    assert.equal(wrongInstance.error, 'scope_violation');

    const send = await scopedCall(srv.url, created.token, 'woc_queue_send', {
      instance_id: RUNNING_INST.id,
      username: chat,
      kind: 'text',
      text: 'hi',
    });
    assert.equal(send.error, 'tool_forbidden');

    assert.equal(srv.agentSessions.bump(created.scope.sid), true);
    const revoked = await scopedRpc(srv.url, created.token, 'tools/list');
    assert.equal(revoked.status, 401);
  } finally {
    await srv.close();
  }
});

test('scoped auto token: send bound to chat, jobs private to the session', async () => {
  const fp = makeTestFingerprint();
  const srv = await buildMockMcpServer({
    ...queueDeps(testChat(async () => fp)),
    withInputLock: async (_inst, run) => run(),
    clearInputInInstance: async () => {},
    pasteDraftInInstance: async () => {},
    sendReturnInInstance: async () => {},
  });
  assert.ok(srv.agentSessions);
  try {
    const chat = 'test@chatroom';
    const a = srv.agentSessions.create({
      instance: RUNNING_INST.id,
      wxid: 'wxid_self',
      chat,
      mode: 'auto',
    });
    const b = srv.agentSessions.create({
      instance: RUNNING_INST.id,
      wxid: 'wxid_self',
      chat: 'other@chatroom',
      mode: 'auto',
    });

    const list = await scopedRpc(srv.url, a.token, 'tools/list');
    const names = list.body.result.tools.map((t: any) => t.name);
    assert.ok(names.includes('woc_queue_send'));
    assert.ok(names.includes('woc_queue_status'));
    assert.ok(names.includes('woc_prepare_file'));

    const preparePath = await scopedCall(srv.url, a.token, 'woc_prepare_file', {
      instance_id: RUNNING_INST.id,
      path: '/config/Desktop/a.mp4',
    });
    assert.equal(preparePath.error, 'tool_forbidden');

    const wrongUser = await scopedCall(srv.url, a.token, 'woc_queue_send', {
      instance_id: RUNNING_INST.id,
      username: 'other@chatroom',
      kind: 'text',
      text: 'hi',
    });
    assert.equal(wrongUser.error, 'scope_violation');

    const wrongKind = await scopedCall(srv.url, a.token, 'woc_queue_send', {
      instance_id: RUNNING_INST.id,
      username: chat,
      kind: 'image',
      mime_type: 'image/png',
      image_base64: 'AAAA',
    });
    assert.equal(wrongKind.error, 'tool_forbidden');

    srv.agentSessions.beginTurn(a.scope.sid);
    const sent = await scopedCall(srv.url, a.token, 'woc_queue_send', {
      instance_id: RUNNING_INST.id,
      username: chat,
      kind: 'text',
      text: 'hello',
    });
    assert.ok(typeof sent.job_id === 'string' && /^[0-9a-f]{32}$/.test(sent.job_id));

    const second = await scopedCall(srv.url, a.token, 'woc_queue_send', {
      instance_id: RUNNING_INST.id,
      username: chat,
      kind: 'text',
      text: 'again',
    });
    assert.equal(second.error, 'turn_already_sent');

    const own = await scopedCall(srv.url, a.token, 'woc_queue_status', {
      instance_id: RUNNING_INST.id,
      job_id: sent.job_id,
    });
    assert.equal(own.job_id, sent.job_id);

    const foreign = await scopedCall(srv.url, b.token, 'woc_queue_status', {
      instance_id: RUNNING_INST.id,
      job_id: sent.job_id,
    });
    assert.equal(foreign.error, 'job_not_found');

    const resumeForeign = await scopedCall(srv.url, b.token, 'woc_queue_resume', {
      instance_id: RUNNING_INST.id,
      blocked_job_id: sent.job_id,
    });
    assert.equal(resumeForeign.error, 'job_not_found');

    const statusNoJob = await scopedCall(srv.url, a.token, 'woc_queue_status', {
      instance_id: RUNNING_INST.id,
    });
    assert.equal(statusNoJob.error, 'job_id_required');
  } finally {
    await srv.close();
  }
});
