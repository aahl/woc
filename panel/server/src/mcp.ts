// MCP（Model Context Protocol）端点：POST /mcp，Streamable HTTP 的无状态 JSON 响应模式。
// 让 AI 客户端查看实例状态 / 日志 / 截图；打开 MCP_ALLOW_WRITE 后可点击、滚动，以及入队打开会话或发送消息。
// 没设 MCP_AUTH_TOKEN 时整个端点不注册。协议只用到 initialize / ping / tools/list / tools/call 四个请求，
// 直接按 JSON-RPC 处理，不引入 SDK 依赖（R7）。实例里的操作见 mcp-desktop.ts。
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isAllowedHost } from './host-guard.js';
import { instanceAppType, publicInstance, type Instance } from './store.js';
import { msgdbStatus, msgdbQuery, msgdbMediaLocate, fileStreamFromContainer, type MediaLocate, type MsgdbResult } from './msgdb.js';
import { signMediaId } from './media-handle.js';
import { AgentSessions, bearerValue, type AgentScope } from './agent-token.js';
import type { ClipboardTextResult, RuntimeState, TransferFile, WechatStatus } from './docker.js';
import {
  compareSessionFingerprints,
  DEFAULT_EDITOR_MAX_DIFF_PIXELS,
  DEFAULT_VIDEO_LIST_LIMIT,
  DEFAULT_VIDEO_MAX_WIDTH,
  DisplaySizeMismatchError,
  InputCommandError,
  isInSendButtonZone,
  MAX_VIDEO_FRAMES,
  MAX_VIDEO_LIST_LIMIT,
  MAX_VIDEO_MAX_WIDTH,
  MIN_VIDEO_MAX_WIDTH,
  VideoInspectError,
  type ClickOptions,
  type MouseButton,
  type ScreenshotCrop,
  type ScreenshotOptions,
  type ScreenshotResult,
  type ScrollDirection,
  type ScrollOptions,
  type SessionFingerprint,
  type WechatVideoInspectOptions,
  type WechatVideoInspectResult,
  type WechatVideoItem,
  type WechatWindowInfo,
  type FileKind,
  type FileProbeOptions,
  type FileProbeResult,
  VideoSendError,
  probeFileInInstance,
  stageVideoInInstance,
  clearInputInInstance, pasteDraftInInstance, pasteDraftImageInInstance, sendReturnInInstance,
  scrollInInstance,
  withInstanceInputLock,
} from './mcp-desktop.js';
import { DIAG_RANGES, filterSince, rangeToMs } from './logs.js';
import { importVideoFromUrl, MediaImportError, videoNameFromUrl } from './media-import.js';
import { createChatOcr, openChat, type OpenChatDeps } from './open-chat.js';
import { OperationQueue, type QueueAttempt, type QueueOutcome } from './operation-queue.js';
import { checkQueueDesktop, prepareQueueDesktop, queueEditorEmpty } from './mcp-queue-desktop.js';

const MCP_BODY_LIMIT_BYTES = 256 * 1024; // 256 KiB JSON-RPC payload cap
// Protocol revisions this endpoint answers to; an unknown requested revision is answered with the newest one.
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];

export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}
const DEFAULT_LOG_TAIL = 100;
const MCP_WRITE_BODY_LIMIT_BYTES = 8 * 1024 * 1024; // 8 MiB cap when write tools enabled (allows base64 images up to 4 MiB)
const MAX_DRAFT_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MiB decoded image cap
const MAX_CLIPBOARD_IMAGE_RETURN_BYTES = 8 * 1024 * 1024; // 8 MiB cap on returned original clipboard PNG
const ALLOWED_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'] as const;
const DRAFT_IMAGE_SETTLE_MS = 250;

function hasValidImageSignature(mime: string, b: Buffer): boolean {
  if (mime === 'image/png') {
    return b.length >= 24 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && b.toString('ascii', 12, 16) === 'IHDR';
  }
  if (mime === 'image/jpeg') return b.length >= 4 && b[0] === 255 && b[1] === 216 && b[2] === 255;
  if (mime === 'image/gif') return b.length >= 10 && /GIF8[79]a/.test(b.toString('ascii', 0, 6));
  if (mime === 'image/webp') return b.length >= 16 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP';
  if (mime === 'image/bmp') return b.length >= 26 && b.toString('ascii', 0, 2) === 'BM';
  return false;
}

// 只保留文件名：去路径、控制字符；保留原扩展名（没有就用 fallback 的）。
function sanitizeFileName(raw: string, fallback: string): string {
  const base = raw.split(/[\\/]/).pop() || fallback;
  const extMatch = /\.[A-Za-z0-9]{1,12}$/.exec(base);
  const ext = extMatch ? extMatch[0] : (fallback.match(/\.[A-Za-z0-9]{1,12}$/)?.[0] || '');
  const stem = base
    .replace(/\.[^.]*$/, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/^[.\s]+/, '')
    .slice(0, 100)
    .trim();
  return `${stem || 'file'}${ext}`;
}

const VIDEO_EXT_RE = /\.(mp4|mov|m4v)$/i;
function kindForName(name: string): FileKind {
  return VIDEO_EXT_RE.test(name) ? 'video' : 'file';
}

function parseQueueImageArgs(args: Record<string, unknown>): { mimeType: string; imageBuf: Buffer } {
  const mimeType = args.mime_type;
  if (typeof mimeType !== 'string' || !(ALLOWED_IMAGE_MIMES as readonly string[]).includes(mimeType)) {
    throw new Error(`invalid_argument: mime_type must be one of ${ALLOWED_IMAGE_MIMES.join(', ')}`);
  }
  const rawB64 = args.image_base64;
  if (typeof rawB64 !== 'string' || rawB64.trim().length === 0) {
    throw new Error('invalid_argument: image_base64 must be a non-empty base64 string');
  }
  const cleanB64 = rawB64.replace(/\s+/g, '');
  if (cleanB64.length > Math.ceil((MAX_DRAFT_IMAGE_BYTES * 4) / 3) + 4) {
    throw new Error(`invalid_argument: image exceeds ${MAX_DRAFT_IMAGE_BYTES} bytes`);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleanB64) || cleanB64.length % 4 !== 0) {
    throw new Error('invalid_argument: image_base64 is not valid base64');
  }
  const imageBuf = Buffer.from(cleanB64, 'base64');
  if (imageBuf.length === 0 || imageBuf.length > MAX_DRAFT_IMAGE_BYTES) {
    throw new Error(`invalid_argument: decoded image must be 1..${MAX_DRAFT_IMAGE_BYTES} bytes`);
  }
  if (!hasValidImageSignature(mimeType, imageBuf)) {
    throw new Error('invalid_argument: image content does not match mime_type signature');
  }
  return { mimeType, imageBuf };
}
const MAX_LOG_TAIL = 500;
const MAX_LOG_BYTES = 64 * 1024; // 64 KiB cap on returned log text
const DEFAULT_SCREENSHOT_MAX_WIDTH = 1280;
const MIN_SCREENSHOT_MAX_WIDTH = 320;
const MAX_SCREENSHOT_MAX_WIDTH = 2560;
const MAX_DRAFT_TEXT_CHARS = 500;
const DEFAULT_CONFIRM_MAX_SAMPLES = 3;
const DEFAULT_CONFIRM_SAMPLE_DELAY_MS = 350;
const DEFAULT_POST_SEND_SETTLE_MS = 300;
const MAX_EDITOR_MAX_DIFF_PIXELS = 100_000;
const DEFAULT_WRITE_WINDOW_MS = 60_000;
const DEFAULT_WRITE_MAX_PER_WINDOW = 20;
const DEFAULT_SEND_WINDOW_MS = 60_000;
const DEFAULT_SEND_MAX_PER_WINDOW = 3;
const DEFAULT_SEND_MIN_INTERVAL_MS = 3_000;
const MAX_VIDEO_SEND_BYTES = 100 * 1024 * 1024;
const VIDEO_TOKEN_TTL_MS = 10 * 60_000;
const MAX_VIDEO_TOKENS = 32; // 100 MiB cap on a video file dispatched from the instance
// 刚登录/补同步时微信桌面可能短暂未就绪：前置检查失败且确认没发出时短退避重试，不暂停整个实例队列。
const PRECONDITION_RETRY_DELAYS_MS = [1_000, 3_000, 10_000, 15_000] as const;
const MAX_MEDIA_BASE64_BYTES = 10 * 1024 * 1024;

async function readMediaFileBytes(inst: Instance, path: string, maxBytes = MAX_MEDIA_BASE64_BYTES): Promise<Buffer | null> {
  const stream = await fileStreamFromContainer(inst, path);
  if (!stream) return null;
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer | string>) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        (stream as unknown as { destroy?: () => void }).destroy?.();
        throw new Error('media_too_large');
      }
      chunks.push(buf);
    }
  } catch (e: any) {
    if (e?.message === 'media_too_large') throw e;
    return null;
  }
  return Buffer.concat(chunks);
}

export interface ControlLockInfo {
  active: boolean;
  holder: string | null;
  ageMs: number | null;
}

export interface WriteRateLimitConfig {
  writeWindowMs?: number;
  writeMaxPerWindow?: number;
  sendWindowMs?: number;
  sendMaxPerWindow?: number;
  sendMinIntervalMs?: number;
}

export interface McpDeps {
  authToken?: string;
  /** 签媒体句柄用的密钥（默认取 authToken；面板部署里两者同源）。 */
  mcpToken?: string;
  /** 会话级 scoped token 注册表；不传时由 registerMcp 内部创建。 */
  agentSessions?: AgentSessions;
  allowWrite?: boolean;
  allowDbRead?: boolean;
  allowedHosts: string[];
  panelVersion: string;
  dockerHealthy: () => Promise<boolean>;
  listInstances: () => Instance[];
  findInstance: (id: string) => Instance | undefined;
  instanceRuntime: (inst: Instance) => Promise<RuntimeState>;
  instanceUptimeSec: (inst: Instance) => Promise<number | null>;
  instanceMemoryMB: (inst: Instance) => Promise<number>;
  instanceHttpHealthy: (inst: Instance) => Promise<boolean>;
  wechatStatus: (inst: Instance) => Promise<WechatStatus>;
  instanceLogs: (inst: Instance, tail?: number) => Promise<string>;
  readInstanceLog: (id: string) => string;
  listInstanceFiles: (inst: Instance) => Promise<TransferFile[]>;
  /** Test hooks for woc_get_media; production defaults use msgdbMediaLocate / fileStreamFromContainer. */
  locateMedia?: (inst: Instance, chat: string, localId: number, account?: string) => Promise<MediaLocate>;
  readMediaBytes?: (inst: Instance, path: string) => Promise<Buffer | null>;
  wechatWindowInfo: (inst: Instance) => Promise<WechatWindowInfo>;
  captureInstanceScreenshot: (inst: Instance, opts?: ScreenshotOptions) => Promise<ScreenshotResult>;
  readClipboardImage?: (inst: Instance) => Promise<Buffer>;
  readClipboardText?: (inst: Instance) => Promise<ClipboardTextResult>;
  listWechatVideos?: (inst: Instance, limit?: number) => Promise<WechatVideoItem[]>;
  inspectWechatVideo?: (inst: Instance, opts?: WechatVideoInspectOptions) => Promise<WechatVideoInspectResult>;
  clickInInstance?: (inst: Instance, opts: ClickOptions) => Promise<{ displayWidth: number; displayHeight: number }>;
  scrollInInstance?: (inst: Instance, opts: ScrollOptions) => Promise<{ displayWidth: number; displayHeight: number }>;
  pasteDraftInInstance?: typeof pasteDraftInInstance;
  pasteDraftImageInInstance?: typeof pasteDraftImageInInstance;
  clearInputInInstance?: typeof clearInputInInstance;
  sendReturnInInstance?: typeof sendReturnInInstance;
  stageVideoInInstance?: typeof stageVideoInInstance;
  prepareQueueDesktop?: typeof prepareQueueDesktop;
  checkQueueDesktop?: typeof checkQueueDesktop;
  videoTokenTtlMs?: number;
  probeFileInInstance?: (inst: Instance, opts: FileProbeOptions) => Promise<FileProbeResult>;
  uploadVideoToInstance?: (inst: Instance, subdir: string, name: string, size: number, body: AsyncIterable<Buffer>) => Promise<void>;
  importVideoFromUrl?: typeof importVideoFromUrl;
  // Runs op while holding the instance input lock (non-reentrant; rejects with statusCode 409 when busy).
  withInputLock?: <T>(inst: Instance, op: () => Promise<T>) => Promise<T>;
  captureSessionFingerprint?: (inst: Instance) => Promise<SessionFingerprint>;
  openChatDeps?: OpenChatDeps;
  effectiveLimits: (inst: Instance) => { soft: number; hard: number };
  activeVncViewerCount: (id: string) => number;
  getControlLock: (id: string) => ControlLockInfo;
  hasActiveSession: (id: string) => boolean;
  editorMaxDiffPixels?: number | null;
  confirmMaxSamples?: number;
  confirmSampleDelayMs?: number;
  postSendSettleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  rateLimits?: WriteRateLimitConfig;
  now?: () => number;
  log?: (line: string) => void;
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const WRITE_NON_DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const QUEUE_REQUEST_ID_SCHEMA = { type: 'string', minLength: 1, maxLength: 128,
  description: 'Optional idempotency key scoped to this instance while the job is retained.' };

const WRITE_DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export const MCP_TOOLS: Tool[] = [
  {
    name: 'woc_health',
    description:
      'Check WechatOnCloud panel health, version/revision, Docker socket proxy connectivity (docker.ping), and running/stopped instance counts.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_list_instances',
    description:
      'List all configured WOC instances with sanitized metadata (no secrets), runtime state, uptime, memory usage, active VNC viewer count, and control lock holder. Never starts stopped containers.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_instance_status',
    description:
      'Get detailed read-only status for a single WOC instance (runtime state, uptime, memory MB vs watchdog soft/hard limits, VNC HTTP health, WeChat status, active VNC viewers, control lock). Returns instance_stopped cleanly when stopped.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'Instance ID (from woc_list_instances).',
        },
      },
      required: ['instance_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_get_logs',
    description:
      'Read recent container logs (and optional persistent history) for a WOC instance, capped in lines and bytes. When the instance is stopped, live logs are omitted with instance_stopped=true and containers are never started.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'Instance ID (from woc_list_instances).',
        },
        tail: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LOG_TAIL,
          description: `Number of live log lines to fetch (default ${DEFAULT_LOG_TAIL}, max ${MAX_LOG_TAIL}).`,
        },
        include_history: {
          type: 'boolean',
          description: 'Include persistent panel-side instance history log (default false).',
        },
        range: {
          type: 'string',
          enum: ['24h', '7d', '30d', '1y'],
          description: 'Optional time window filter when include_history is true (default 24h).',
        },
      },
      required: ['instance_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_list_files',
    description:
      'List files currently in the instance transfer folder (~/Desktop). Returns instance_stopped cleanly if the instance is not running.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'Instance ID (from woc_list_instances).',
        },
      },
      required: ['instance_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_window_info',
    description:
      'Read X11 display resolution and visible WeChat main window geometry/title inside a running instance. Returns instance_stopped cleanly if stopped.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'Instance ID (from woc_list_instances).',
        },
      },
      required: ['instance_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_screenshot',
    description:
      'Capture an in-memory PNG screenshot of a running instance X11 display (never written to disk, never starts stopped containers). Returns an MCP image block plus JSON metadata including display/image dimensions and WeChat window geometry.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'Instance ID (from woc_list_instances).',
        },
        max_width: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_SCREENSHOT_MAX_WIDTH,
          description: `Target max image width in pixels (default ${DEFAULT_SCREENSHOT_MAX_WIDTH}; 0 for full native resolution; otherwise ${MIN_SCREENSHOT_MAX_WIDTH}-${MAX_SCREENSHOT_MAX_WIDTH}).`,
        },
        full_resolution: {
          type: 'boolean',
          description: 'When true, capture at full native display width without downscaling (overrides max_width).',
        },
        crop: {
          type: 'object',
          description: 'Optional crop rectangle in native X11 display coordinates (clamped to display bounds).',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
          },
          required: ['x', 'y', 'width', 'height'],
          additionalProperties: false,
        },
      },
      required: ['instance_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_read_clipboard_image',
    description:
      'Read the original full-resolution PNG image currently in a running instance X11 clipboard (e.g. after right-clicking an image in WeChat and choosing Copy). Read-only, never starts stopped containers, never writes to disk (max 8 MiB). Returns the PNG as an MCP image block plus JSON metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'Instance ID (from woc_list_instances).',
        },
      },
      required: ['instance_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_read_clipboard_text',
    description:
      'Read the plain UTF-8 text currently in a running instance X11 clipboard (e.g. after selecting and copying a message, link, or long text in the app). Read-only, never starts stopped containers, capped at 64 KiB (truncates cleanly at a UTF-8 boundary with truncated=true when longer).',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'Instance ID (from woc_list_instances).',
        },
      },
      required: ['instance_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_list_videos',
    description:
      'WeChat instances only. List recently cached unencrypted WeChat videos (.mp4 and cover thumbnails) sorted by modification time descending, without reading any encrypted database or exposing account wxid paths. Returns opaque video_id identifiers for use with woc_inspect_video.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'WeChat instance ID (from woc_list_instances).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_VIDEO_LIST_LIMIT,
          description: `Maximum number of videos to return (default ${DEFAULT_VIDEO_LIST_LIMIT}, max ${MAX_VIDEO_LIST_LIMIT}).`,
        },
      },
      required: ['instance_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_inspect_video',
    description:
      'WeChat instances only. Extract evenly spaced JPEG keyframes from an unencrypted cached WeChat .mp4 video using in-container ffmpeg (in-memory only, no temp files, no DB decryption, max 8 MiB total). Omit video_id to inspect the most recently received or played video. Automatically falls back to the cover thumbnail (video_status="thumbnail_only") if the .mp4 has not been downloaded yet.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'WeChat instance ID (from woc_list_instances).',
        },
        video_id: {
          type: 'string',
          description: 'Optional opaque video_id from woc_list_videos (omit to inspect the latest video by modification time).',
        },
        frames: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_VIDEO_FRAMES,
          description: `Optional number of evenly spaced keyframes to extract (1-${MAX_VIDEO_FRAMES}; omit for automatic 4/5/6 based on duration).`,
        },
        max_width: {
          type: 'integer',
          minimum: MIN_VIDEO_MAX_WIDTH,
          maximum: MAX_VIDEO_MAX_WIDTH,
          description: `Max width in pixels for each extracted JPEG frame (default ${DEFAULT_VIDEO_MAX_WIDTH}, range ${MIN_VIDEO_MAX_WIDTH}-${MAX_VIDEO_MAX_WIDTH}).`,
        },
      },
      required: ['instance_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

// 读侧工具：解密本地库后的结构化聊天数据。整体由 MCP_ALLOW_DB_READ=1 控制，
// 关闭时这些工具不注册（调用方看到 unknown_tool），和写工具的处理一致。
export const MCP_DB_TOOLS: Tool[] = [
  {
    name: 'woc_db_status',
    description:
      'Read-only status of local chat databases: WeChat version/arch, accounts, which DBs are cached, decrypted page counts, WAL segments, cache size, and whether a passphrase is stored. Use it before other db tools; it tells you if you must ask the operator to authorize the instance.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: { type: 'string', description: 'Instance ID (from woc_list_instances).' },
      },
      required: ['instance_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_list_chats',
    description:
      'List recent chats, newest first. unread_count is the PC client snapshot (cleared when a human opens the chat) and is for display only. Use before_sort_ts from the last item for paging.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: { type: 'string' },
        account: { type: 'string', description: 'Account username; required when the instance has more than one.' },
        limit: { type: 'number', description: 'Max chats (default 50, cap 200).' },
        before_sort_ts: { type: 'number', description: 'Page backward from this sort_timestamp.' },
        unread_only: { type: 'boolean' },
        include_hidden: { type: 'boolean' },
      },
      required: ['instance_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_get_messages',
    description:
      'Read messages from one chat, newest first. local_id is monotonic within a chat. To process only new messages, persist the highest local_id you have handled (returned as next_after_local_id) and pass it as after_local_id next time. Without it you will re-read the same tail. Do not reuse a cursor across chats. Reading never marks messages as read in WeChat; the panel stores no processing state.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: { type: 'string' },
        chat: { type: 'string', description: 'Chat username (from woc_list_chats), e.g. wxid_xxx or 123@chatroom.' },
        account: { type: 'string' },
        limit: { type: 'number', description: 'Max messages (default 50, cap 200).' },
        before_local_id: { type: 'number', description: 'Page backward (older).' },
        after_local_id: { type: 'number', description: 'Only messages newer than this cursor.' },
      },
      required: ['instance_id', 'chat'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_search_messages',
    description:
      'Keyword search over local message text (LIKE scan, no index). Provide chat or since to bound the scan; without either it stops early and sets scan_truncated. Text is capped per message and group prefixes are stripped.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: { type: 'string' },
        query: { type: 'string', description: 'Keyword, at least 2 characters.' },
        account: { type: 'string' },
        chat: { type: 'string', description: 'Limit to one chat.' },
        since: { type: 'number', description: 'Unix seconds; only messages at or after this time.' },
        limit: { type: 'number', description: 'Max hits (default 20, cap 50).' },
      },
      required: ['instance_id', 'query'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_list_contacts',
    description:
      'Search contacts and groups by username, alias, remark or nickname. Returns username/alias/remark/nick_name plus is_group/is_friend; never returns phone numbers.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: { type: 'string' },
        query: { type: 'string', description: 'At least 2 characters.' },
        account: { type: 'string' },
        limit: { type: 'number', description: 'Max contacts (default 20, cap 50).' },
      },
      required: ['instance_id', 'query'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_get_chat_members',
    description:
      'List participants of a group chat, parsed from the room protobuf blob (source=room_data, full member list including lurkers, names are in-group nicknames). If the blob cannot be parsed the result falls back to message senders (source=messages, degraded=true) and covers only members who spoke.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: { type: 'string' },
        chat: { type: 'string', description: 'Group chat username (…@chatroom).' },
        account: { type: 'string' },
      },
      required: ['instance_id', 'chat'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_get_media',
    description:
      'Locate a media or attachment message (image/video/file) and return metadata plus a signed download URL. Images are returned as thumbnails unless the original was downloaded in the client (variant field says which). Videos are the plaintext mp4; files are returned as-is with mime inferred from the extension. The URL is absolute, works without auth until it expires (24h), and can be GET directly to fetch the bytes. Set base64=true to also return the bytes base64-encoded (up to 10 MiB).',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: { type: 'string' },
        chat: { type: 'string', description: 'Chat username where the media message lives.' },
        local_id: { type: 'number', description: 'Message local_id (from woc_get_messages or an event).' },
        account: { type: 'string' },
        base64: { type: 'boolean', default: false, description: 'If true, include the media bytes as base64 (up to 10 MiB).' },
      },
      required: ['instance_id', 'chat', 'local_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

export const MCP_WRITE_TOOLS: Tool[] = [
  {
    name: 'woc_open_chat',
    description: 'Enqueue opening a WeChat chat by exact database username. Returns a job_id to poll with woc_queue_status. Opens only a unique visible match, may mark it read, never sends.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' }, username: { type: 'string' }, request_id: QUEUE_REQUEST_ID_SCHEMA },
      required: ['instance_id', 'username'], additionalProperties: false },
    annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: 'woc_queue_send',
    description: 'Enqueue automatic WeChat sending by exact database username, without a human review step. Use woc_queue_status to check the result. Each job reopens and verifies its target; videos use drag only.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: { type: 'string' }, username: { type: 'string' }, request_id: QUEUE_REQUEST_ID_SCHEMA,
        kind: { type: 'string', enum: ['text', 'image', 'video'] },
        text: { type: 'string', minLength: 1, maxLength: MAX_DRAFT_TEXT_CHARS },
        mime_type: { type: 'string', enum: [...ALLOWED_IMAGE_MIMES] },
        image_base64: { type: 'string', description: 'Image bytes, up to 4 MiB decoded.' },
        path: { type: 'string', description: 'Absolute path inside the instance under a configured video root.' },
        file_token: { type: 'string', description: 'Single-use video token from woc_prepare_file.' },
      },
      oneOf: [{ properties: { kind: { const: 'text' } }, required: ['text'] },
        { properties: { kind: { const: 'image' } }, required: ['mime_type', 'image_base64'] },
        { properties: { kind: { const: 'video' } }, required: ['path'] },
        { properties: { kind: { const: 'video' } }, required: ['file_token'] }],
      required: ['instance_id', 'username', 'kind'], additionalProperties: false,
    },
    annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: 'woc_queue_status',
    description: 'Read the instance queue or one retained job. Acceptance does not mean sent. A blocked job is never automatically retried.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' }, job_id: { type: 'string' } },
      required: ['instance_id'], additionalProperties: false },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_queue_cancel',
    description: 'Cancel a queued job that has not started. This never changes the WeChat desktop.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' }, job_id: { type: 'string' } },
      required: ['instance_id', 'job_id'], additionalProperties: false },
    annotations: WRITE_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: 'woc_queue_resume',
    description: 'After inspecting the desktop, acknowledge the specified blocked job and resume pending jobs. This does not retry the blocked job.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' }, blocked_job_id: { type: 'string' } },
      required: ['instance_id', 'blocked_job_id'], additionalProperties: false },
    annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: 'woc_click',
    description:
      'Click at native X11 coordinates inside a running instance. Rejects mismatched display dimensions, human control, or a click in the WeChat Send button zone.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'Instance ID (from woc_list_instances).',
        },
        x: {
          type: 'number',
          description: 'Target X coordinate in native X11 display pixels.',
        },
        y: {
          type: 'number',
          description: 'Target Y coordinate in native X11 display pixels.',
        },
        display_width: {
          type: 'integer',
          minimum: 1,
          description: 'Expected live X11 display width (must match current display).',
        },
        display_height: {
          type: 'integer',
          minimum: 1,
          description: 'Expected live X11 display height (must match current display).',
        },
        button: {
          type: 'string',
          enum: ['left', 'right', 'middle'],
          description: 'Mouse button to click (default left).',
        },
        double_click: {
          type: 'boolean',
          description: 'Perform a double click when true (default false).',
        },
      },
      required: ['instance_id', 'x', 'y', 'display_width', 'display_height'],
      additionalProperties: false,
    },
    annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: 'woc_scroll',
    description:
      'Scroll at native X11 coordinates inside a running instance. Rejects mismatched display dimensions or human control.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'Instance ID (from woc_list_instances).',
        },
        x: {
          type: 'number',
          description: 'Pointer X coordinate in native X11 display pixels.',
        },
        y: {
          type: 'number',
          description: 'Pointer Y coordinate in native X11 display pixels.',
        },
        display_width: {
          type: 'integer',
          minimum: 1,
          description: 'Expected live X11 display width (must match current display).',
        },
        display_height: {
          type: 'integer',
          minimum: 1,
          description: 'Expected live X11 display height (must match current display).',
        },
        direction: {
          type: 'string',
          enum: ['up', 'down', 'left', 'right'],
          description: 'Scroll direction.',
        },
        clicks: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Number of wheel steps (1..20, default 3).',
        },
      },
      required: ['instance_id', 'x', 'y', 'display_width', 'display_height', 'direction'],
      additionalProperties: false,
    },
    annotations: WRITE_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: 'woc_prepare_file',
    description:
      'Stage a file for sending. Agent sessions must pass a public http/https URL (url) and the panel downloads it into the instance; admin clients may also pass an allowed instance path. Videos get size, path and ffprobe checks. Returns a single-use file_token (10 min) for woc_queue_send with kind=video. Does not touch the GUI.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'WeChat instance ID (from woc_list_instances).',
        },
        url: {
          type: 'string',
          description: 'http/https URL. Mutually exclusive with path.',
        },
        path: {
          type: 'string',
          description: 'Absolute path inside the instance. Mutually exclusive with url.',
        },
        display_name: {
          type: 'string',
          description: 'Optional file name shown in WeChat (defaults to the URL/path basename).',
        },
      },
      required: ['instance_id'],
      additionalProperties: false,
    },
    annotations: WRITE_NON_DESTRUCTIVE_ANNOTATIONS,
  },
];


// ---------- Prepared video tokens (prepare → send), single-use, in-memory only ----------
interface PreparedVideoEntry {
  token: string;
  instanceId: string;
  path: string;
  name: string;
  sizeBytes: number;
  sha256: string;
  kind: FileKind;
  createdAt: number;
  expiresAt: number;
}

class VideoTokenStore {
  private readonly entries = new Map<string, PreparedVideoEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(opts: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? VIDEO_TOKEN_TTL_MS;
    this.maxEntries = opts.maxEntries ?? MAX_VIDEO_TOKENS;
    this.now = opts.now ?? (() => Date.now());
  }

  private prune(ts: number): void {
    for (const [t, e] of this.entries) if (ts > e.expiresAt) this.entries.delete(t);
  }

  create(instanceId: string, path: string, name: string, sizeBytes: number, sha256: string, kind: FileKind, token = randomBytes(16).toString('hex')): PreparedVideoEntry {
    const ts = this.now();
    this.prune(ts);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const entry: PreparedVideoEntry = {
      token,
      instanceId,
      path,
      name,
      sizeBytes,
      sha256,
      kind,
      createdAt: ts,
      expiresAt: ts + this.ttlMs,
    };
    this.entries.set(token, entry);
    return entry;
  }

  // 单次使用：取用即删除，避免同一 token 被重复发送。
  consume(token: string, instanceId: string): { entry: PreparedVideoEntry } | { error: 'file_token_not_found' | 'file_token_expired' | 'file_token_instance_mismatch' } {
    const entry = this.entries.get(token);
    if (!entry) return { error: 'file_token_not_found' };
    if (entry.instanceId !== instanceId) return { error: 'file_token_instance_mismatch' };
    this.entries.delete(token);
    if (this.now() >= entry.expiresAt) return { error: 'file_token_expired' };
    return { entry };
  }
}

// ---------- Sliding-Window Write Rate Limiter ----------
class WriteRateLimiter {
  private readonly writeHits: number[] = [];
  private readonly sendHits: number[] = [];
  private readonly writeWindowMs: number;
  private readonly writeMax: number;
  private readonly sendWindowMs: number;
  private readonly sendMax: number;
  private readonly sendMinIntervalMs: number;
  private readonly now: () => number;

  constructor(cfg: WriteRateLimitConfig = {}, now: () => number = () => Date.now()) {
    this.writeWindowMs = cfg.writeWindowMs ?? DEFAULT_WRITE_WINDOW_MS;
    this.writeMax = cfg.writeMaxPerWindow ?? DEFAULT_WRITE_MAX_PER_WINDOW;
    this.sendWindowMs = cfg.sendWindowMs ?? DEFAULT_SEND_WINDOW_MS;
    this.sendMax = cfg.sendMaxPerWindow ?? DEFAULT_SEND_MAX_PER_WINDOW;
    this.sendMinIntervalMs = cfg.sendMinIntervalMs ?? DEFAULT_SEND_MIN_INTERVAL_MS;
    this.now = now;
  }

  private prune(arr: number[], windowMs: number, ts: number): void {
    const cutoff = ts - windowMs;
    while (arr.length > 0 && arr[0] <= cutoff) arr.shift();
  }

  sendDelay(): number {
    const ts = this.now();
    this.prune(this.sendHits, this.sendWindowMs, ts);
    const last = this.sendHits.at(-1);
    return Math.max(0, last === undefined ? 0 : last + this.sendMinIntervalMs - ts,
      this.sendHits.length >= this.sendMax ? this.sendHits[0] + this.sendWindowMs - ts : 0);
  }

  recordSend(): void { this.sendHits.push(this.now()); }

  checkAndRecord(): { allowed: true } | { allowed: false; retryAfterMs: number; scope: 'write' } {
    const ts = this.now();
    this.prune(this.writeHits, this.writeWindowMs, ts);
    if (this.writeHits.length >= this.writeMax) {
      return { allowed: false, retryAfterMs: Math.max(1, this.writeHits[0] + this.writeWindowMs - ts), scope: 'write' };
    }
    this.writeHits.push(ts);
    return { allowed: true };
  }
}

// Constant-time, length-safe Bearer token verification using SHA-256 digests.
export function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !expectedToken) return false;
  const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(authHeader);
  if (!match) return false;
  const providedHash = createHash('sha256').update(match[1], 'utf8').digest();
  const expectedHash = createHash('sha256').update(expectedToken, 'utf8').digest();
  return timingSafeEqual(providedHash, expectedHash);
}

// 会话级 token 的队列响应：只保留自己的任务信息，抹掉别的会话的卡住项和排队位置。
export function redactScopedJobView(view: any): any {
  if (!view || typeof view !== 'object' || view.ok !== true) return view;
  const own = typeof view.job_id === 'string' && view.blocked_job_id === view.job_id;
  const out: Record<string, unknown> = {
    ...view,
    blocked_job_id: own ? view.blocked_job_id : null,
    paused: own,
  };
  delete out.position;
  delete out.wait_reason;
  delete out.retry_after_ms;
  return out;
}

// 媒体下载 URL 的对外 origin：优先显式 WOC_PUBLIC_URL（反代/隧道把 Host 改写成内部地址时必须配），
// 否则按本次请求推导（trustProxy 已开，req.protocol/hostname 会读 X-Forwarded-Proto/Host）。
// 只用于拼返回给调用方的链接，不参与鉴权；Host 含可疑字符时放弃，退回相对路径。
export function mediaOrigin(publicUrl: string, req: FastifyRequest): string | undefined {
  const fixed = publicUrl.trim().replace(/\/+$/, '');
  if (fixed) return fixed;
  const host = req.hostname; // 含端口；trustProxy 开启时会读 X-Forwarded-Host
  if (!host || /[\s/@\\?#]/.test(host)) return undefined;
  return `${req.protocol === 'https' ? 'https' : 'http'}://${host}`;
}

// Per MCP Streamable HTTP spec, reject unexpected browser Origin headers.
// Non-browser MCP clients omit Origin, which is allowed.
export function isOriginAllowed(originHeader: string | undefined, allowedHosts: string[]): boolean {
  if (originHeader === undefined) return true;
  const trimmed = originHeader.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return isAllowedHost(parsed.hostname.toLowerCase(), allowedHosts);
}

function jsonTextResult(payload: unknown, isError = false): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

function requireInstanceId(args: Record<string, unknown>): string {
  const id = args.instance_id;
  if (typeof id !== 'string' || !id.trim() || id.length > 64) {
    throw new Error('invalid_argument: instance_id must be a non-empty string');
  }
  return id.trim();
}

function requireFiniteNumber(args: Record<string, unknown>, key: string): number {
  const v = args[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new Error(`invalid_argument: ${key} must be a finite number`);
  }
  return v;
}

function requirePositiveInt(args: Record<string, unknown>, key: string): number {
  const v = args[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
    throw new Error(`invalid_argument: ${key} must be a positive integer`);
  }
  return v;
}

function truncateTailBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  // Keep the most recent tail bytes; slice at a clean UTF-8 boundary.
  let slice = buf.subarray(buf.length - maxBytes);
  let start = 0;
  while (start < slice.length && (slice[start] & 0xc0) === 0x80) start++;
  slice = slice.subarray(start);
  return { text: slice.toString('utf8'), truncated: true };
}

function parseScreenshotArgs(args: Record<string, unknown>): ScreenshotOptions {
  const fullResolution = args.full_resolution === true;
  let maxWidth = DEFAULT_SCREENSHOT_MAX_WIDTH;
  if (fullResolution) {
    maxWidth = 0;
  } else if (args.max_width !== undefined) {
    if (typeof args.max_width !== 'number' || !Number.isInteger(args.max_width)) {
      throw new Error('invalid_argument: max_width must be an integer');
    }
    if (args.max_width === 0) {
      maxWidth = 0;
    } else if (args.max_width < MIN_SCREENSHOT_MAX_WIDTH || args.max_width > MAX_SCREENSHOT_MAX_WIDTH) {
      throw new Error(
        `invalid_argument: max_width must be 0 or between ${MIN_SCREENSHOT_MAX_WIDTH} and ${MAX_SCREENSHOT_MAX_WIDTH}`,
      );
    } else {
      maxWidth = args.max_width;
    }
  }

  let crop: ScreenshotCrop | undefined;
  if (args.crop !== undefined) {
    if (!args.crop || typeof args.crop !== 'object' || Array.isArray(args.crop)) {
      throw new Error('invalid_argument: crop must be an object { x, y, width, height }');
    }
    const c = args.crop as Record<string, unknown>;
    if (
      typeof c.x !== 'number' || !Number.isFinite(c.x) ||
      typeof c.y !== 'number' || !Number.isFinite(c.y) ||
      typeof c.width !== 'number' || !Number.isFinite(c.width) || c.width <= 0 ||
      typeof c.height !== 'number' || !Number.isFinite(c.height) || c.height <= 0
    ) {
      throw new Error('invalid_argument: crop requires finite numbers x, y and positive width, height');
    }
    crop = { x: c.x, y: c.y, width: c.width, height: c.height };
  }

  return { maxWidth, crop };
}

interface McpRuntimeState {
  allowWrite: boolean;
  allowDbRead: boolean;
  videoPathRoots: string[];
  videoStore: VideoTokenStore;
  editorMaxDiffPixels: number | null;
  rateLimiter: WriteRateLimiter;
  dbRate: Map<string, number[]>;
  now: () => number;
}

const DB_RESPONSE_LIMIT = 512 * 1024;

function clampNumber(value: unknown, fallback: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), max)
    : fallback;
}

/** 响应超过 512 KB 时按「整条」回退数组尾部，并置 truncated。 */
function capDbResponse(res: MsgdbResult): MsgdbResult {
  if (Buffer.byteLength(JSON.stringify(res), 'utf8') <= DB_RESPONSE_LIMIT) return res;
  const copy: Record<string, unknown> = { ...res };
  for (const key of ['messages', 'hits', 'chats', 'contacts', 'members']) {
    const list = copy[key];
    if (!Array.isArray(list)) continue;
    const trimmed = [...list];
    while (trimmed.length > 1 && Buffer.byteLength(JSON.stringify({ ...copy, [key]: trimmed }), 'utf8') > DB_RESPONSE_LIMIT) {
      trimmed.pop();
    }
    copy[key] = trimmed;
    copy.truncated = true;
  }
  return copy as MsgdbResult;
}

function createToolRunner(deps: McpDeps, state: McpRuntimeState, agentSessions: AgentSessions) {
  const log = deps.log ?? ((line: string) => console.log(line));
  const ocrUrl = process.env.MCP_CHAT_OCR_URL?.trim();
  let openChatDeps = deps.openChatDeps;
  if (!openChatDeps && state.allowWrite && state.allowDbRead && ocrUrl && deps.captureSessionFingerprint) {
    try {
      openChatDeps = { ocr: createChatOcr(ocrUrl), capture: deps.captureSessionFingerprint };
    } catch {
      log('[mcp] WeChat queue disabled: invalid MCP_CHAT_OCR_URL');
    }
  }
  const chat = state.allowWrite && state.allowDbRead ? openChatDeps : undefined;
  const queueTools = ['woc_open_chat', 'woc_queue_send', 'woc_queue_status', 'woc_queue_cancel', 'woc_queue_resume'];
  const writeTools = state.allowWrite ? MCP_WRITE_TOOLS.filter((t) => chat || !queueTools.includes(t.name)) : [];
  const dbTools = state.allowDbRead ? MCP_DB_TOOLS : [];
  const activeTools = [...MCP_TOOLS, ...dbTools, ...writeTools];
  const toolsByName = new Map(activeTools.map((t) => [t.name, t]));
  // 读侧的实例允许列表：为空沿用现状（令牌可见全部实例），非空时越权返回 instance_forbidden。
  const dbAllowedInstances = (process.env.MCP_DB_INSTANCES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const dbInstanceAllowed = (id: string) => dbAllowedInstances.length === 0 || dbAllowedInstances.includes(id);

  // 读侧限速：按实例 120 次/分、单个会话 30 次/分。key 是无界增长的会话名，
  // 所以每 5 分钟清一次过期窗口，避免长驻进程里越攒越多。
  const dbRate = (instanceId: string, chat: string | undefined): boolean => {
    const nowMs = state.now();
    if (Math.floor(nowMs / 300000) !== Math.floor((state.dbRate.get('__sweep')?.[0] ?? 0) / 300000)) {
      for (const [k, hits] of state.dbRate) {
        if (k !== '__sweep' && hits.every((t) => nowMs - t >= 60000)) state.dbRate.delete(k);
      }
      state.dbRate.set('__sweep', [nowMs]);
    }
    const check = (key: string, max: number): boolean => {
      const hits = (state.dbRate.get(key) ?? []).filter((t) => nowMs - t < 60000);
      if (hits.length >= max) {
        state.dbRate.set(key, hits);
        return false;
      }
      hits.push(nowMs);
      state.dbRate.set(key, hits);
      return true;
    };
    if (!check(`i:${instanceId}`, 120)) return false;
    if (chat && !check(`c:${instanceId}:${chat}`, 30)) return false;
    return true;
  };

  const auditDb = (
    tool: string,
    instanceId: string,
    chat: string | undefined,
    res: { ok: boolean; error?: string },
    durationMs: number,
  ) => {
    // 审计只记 chat 的哈希与响应大小，绝不记会话名、正文或口令。
    const chatHash = chat ? createHash('sha256').update(chat).digest('hex').slice(0, 12) : '-';
    const bytes = Buffer.byteLength(JSON.stringify(res), 'utf8');
    log(
      `[mcp-audit] ${JSON.stringify({
        ts: new Date(state.now()).toISOString(),
        tool,
        instance_id: instanceId,
        chat_hash: chatHash,
        bytes,
        ok: res.ok,
        error: res.error,
        duration_ms: durationMs,
      })}`,
    );
  };

  const auditWrite = (entry: {
    tool: string;
    instance_id: string;
    text_length?: number;
    result: 'ok' | 'rejected' | 'error';
    error?: string;
    duration_ms: number;
  }) => {
    // Privacy: NEVER log message plaintext, screenshots/base64, or tokens.
    log(`[mcp-audit] ${JSON.stringify({ ts: new Date(state.now()).toISOString(), ...entry })}`);
  };

  const humanInControl = (inst: Instance): Record<string, unknown> | null => {
    const viewers = deps.activeVncViewerCount(inst.id);
    const controlLock = deps.getControlLock(inst.id);
    if (viewers === 0 && !controlLock.active) return null;
    return {
      ok: false,
      error: 'human_in_control',
      instance_id: inst.id,
      active_vnc_viewers: viewers,
      control_lock: controlLock,
      message: 'A human is currently viewing or controlling this instance; write action aborted.',
    };
  };

  // The chat tools read WeChat's window layout; other app types (Chromium, QQ, Telegram, custom) have no such window.
  const unsupportedApp = (tool: string, inst: Instance, t0: number, isWrite: boolean): ToolResult | null => {
    const appType = instanceAppType(inst);
    if (appType === 'wechat') return null;
    if (isWrite) {
      auditWrite({
        tool,
        instance_id: inst.id,
        result: 'rejected',
        error: 'unsupported_app',
        duration_ms: state.now() - t0,
      });
    } else {
      log(`[mcp] tool=${tool} instanceId=${inst.id} durationMs=${state.now() - t0} ok=false reason=unsupported_app`);
    }
    return jsonTextResult({
      ok: false,
      error: 'unsupported_app',
      instance_id: inst.id,
      app_type: appType,
      message: 'This tool only works on WeChat instances.',
    });
  };

  const withLock = deps.withInputLock ?? withInstanceInputLock;
  const isInputBusy = (e: any): boolean => e?.statusCode === 409;
  const inputBusyPayload = (id: string) => ({
    ok: false,
    error: 'input_busy',
    instance_id: id,
    dispatched: 'no',
    message: 'Another input operation is in progress on this instance; nothing was dispatched. Retry shortly.',
  });

  // Maps the known failure modes of click / scroll to structured results.
  const inputFailureResult = (tool: string, id: string, e: unknown, t0: number) => {
    if (e instanceof DisplaySizeMismatchError) {
      auditWrite({ tool, instance_id: id, result: 'rejected', error: 'display_size_mismatch', duration_ms: state.now() - t0 });
      return jsonTextResult({
        ok: false,
        error: 'display_size_mismatch',
        instance_id: id,
        expected_display_width: e.expectedWidth,
        expected_display_height: e.expectedHeight,
        actual_display_width: e.actualWidth,
        actual_display_height: e.actualHeight,
      });
    }
    if (isInputBusy(e)) {
      auditWrite({ tool, instance_id: id, result: 'rejected', error: 'input_busy', duration_ms: state.now() - t0 });
      return jsonTextResult(inputBusyPayload(id));
    }
    if (e instanceof InputCommandError) {
      auditWrite({ tool, instance_id: id, result: e.dispatched === 'no' ? 'rejected' : 'error', error: e.code, duration_ms: state.now() - t0 });
      return jsonTextResult(
        {
          ok: false,
          error: e.code,
          instance_id: id,
          dispatched: e.dispatched,
          detail: e.message,
          message:
            e.dispatched === 'no'
              ? 'Nothing was dispatched to the instance.'
              : 'The input may have been partially dispatched. The in-container process was terminated, so nothing will fire late; take a screenshot before deciding what to do next.',
        },
        e.dispatched !== 'no',
      );
    }
    return null;
  };


  // Shared pre-execution guardrail for all write tools.
  const checkWriteGuards = async (
    inst: Instance,
  ): Promise<
    | { ok: true }
    | { ok: false; error: string; payload: Record<string, unknown> }
  > => {
    const runtime = await deps.instanceRuntime(inst);
    if (runtime !== 'running') {
      return {
        ok: false,
        error: 'instance_stopped',
        payload: {
          ok: false,
          error: 'instance_stopped',
          instance_id: inst.id,
          runtime,
          message: 'Instance is not running; MCP will not start stopped containers.',
        },
      };
    }

    const human = humanInControl(inst);
    if (human) return { ok: false, error: 'human_in_control', payload: human };

    const rate = state.rateLimiter.checkAndRecord();
    if (!rate.allowed) {
      return {
        ok: false,
        error: 'rate_limited',
        payload: {
          ok: false,
          error: 'rate_limited',
          instance_id: inst.id,
          limit_scope: rate.scope,
          retry_after_ms: rate.retryAfterMs,
          message: `Write rate limit exceeded (${rate.scope}); retry after ${rate.retryAfterMs}ms.`,
        },
      };
    }

    return { ok: true };
  };

  type Operation = { kind: 'open' } | { kind: 'text'; text: string } |
    { kind: 'image'; mimeType: string; imageBuf: Buffer } | { kind: 'video'; path: string; sha256?: string };

  const editorEmpty = queueEditorEmpty;

  const sameChat = (before: SessionFingerprint, live: SessionFingerprint) =>
    compareSessionFingerprints(before, live, { editorMaxDiffPixels: null }).match;
  const editorFocusable = (fp: SessionFingerprint): boolean => {
    const win = fp.wechatWindow, editor = fp.editorRegion;
    const x = win.x + win.width - 200, y = win.y + win.height - 80;
    return win.width >= 600 && win.height >= 400 && win.x >= 0 && win.y >= 0 &&
      win.x + win.width <= fp.displayWidth && win.y + win.height <= fp.displayHeight &&
      x > editor.x && x < editor.x + editor.width && y > editor.y && y < editor.y + editor.height;
  };
  const blocked = (error: string, dispatched: 'no' | 'unknown' | true = 'no'): QueueOutcome => ({ state: 'blocked', error, dispatched });
  const failed = (error: string): QueueOutcome => ({ state: 'failed', error, dispatched: 'no' });
  const sleep = deps.sleep ?? delay;
  const prepareDesktop = deps.prepareQueueDesktop ?? prepareQueueDesktop;
  const checkDesktop = deps.checkQueueDesktop ?? checkQueueDesktop;
  const clearInput = deps.clearInputInInstance ?? clearInputInInstance;
  const pasteText = deps.pasteDraftInInstance ?? pasteDraftInInstance;
  const pasteImage = deps.pasteDraftImageInInstance ?? pasteDraftImageInInstance;
  const stageVideo = deps.stageVideoInInstance ?? stageVideoInInstance;
  const pressReturn = deps.sendReturnInInstance ?? sendReturnInInstance;
  let sendInProgress = false;
  let closing = false;
  const queue = new OperationQueue(state.now, (kind) => {
    if (kind === 'open') return undefined;
    if (sendInProgress) return { reason: 'send_in_progress', retryAfterMs: Infinity };
    const retryAfterMs = state.rateLimiter.sendDelay();
    if (retryAfterMs > 0) return { reason: 'rate_limited', retryAfterMs };
  });

  type PreconditionRetryState = { attempt: number };

  const execute = async (id: string, username: string, operation: Operation, handlers: OpenChatDeps, retry?: PreconditionRetryState): Promise<QueueAttempt> => {
    const inst = deps.findInstance(id);
    if (!inst || instanceAppType(inst) !== 'wechat') return failed('instance_not_found');
    const human = () => closing || humanInControl(inst) !== null;
    const sending = operation.kind !== 'open';
    // Serialize send starts globally only to preserve the existing panel-wide send throttle.
    // Per-instance queue ordering and GUI exclusion are independent from this throttle.
    if (sending && sendInProgress) return { reason: 'send_in_progress', retryAfterMs: 250 };
    if (sending) sendInProgress = true;
    let desktopTouched = false;
    let trigger: 'no' | 'unknown' | true = 'no';
    try {
      return await withLock(inst, async (): Promise<QueueAttempt> => {
        if (await deps.instanceRuntime(inst) !== 'running') return failed('instance_stopped');
        if (human()) return { reason: 'human_in_control', retryAfterMs: 1000 };
        const rate = state.rateLimiter.checkAndRecord();
        if (!rate.allowed) return { reason: 'rate_limited', retryAfterMs: rate.retryAfterMs };
        const capture = () => handlers.capture(inst);
        desktopTouched = true;
        await prepareDesktop(inst, human, handlers.ocr);
        if (human()) return blocked('human_in_control');

        // A title digest cannot establish identity or prove nobody changed chats between jobs.
        const opened = await openChat(inst, username, handlers, human, operation.kind !== 'open');
        if (!opened.ok) {
          if (opened.desktop_uncertain) return blocked(opened.error);
          if (opened.error === 'human_in_control') return { reason: 'human_in_control', retryAfterMs: 1000 };
          return failed(opened.error);
        }
        const target = await capture();
        if (!sameChat(opened.fingerprint, target)) return blocked('session_changed');
        if (human()) return blocked('human_in_control');
        if (operation.kind === 'open') return { state: 'opened', header_digest: opened.fingerprint.headerDigest };
        if (!editorFocusable(target)) return blocked('editor_layout_unverified');

        let clean = target;
        if (operation.kind === 'video') {
          if (!editorEmpty(target)) return blocked('existing_draft');
        } else {
          await clearInput(inst, target.wechatWindow);
          clean = await capture();
          if (!sameChat(target, clean) || !editorEmpty(clean)) return blocked('editor_cleanup_unconfirmed');
          if (human()) return blocked('human_in_control');
        }

        if (operation.kind === 'text') await pasteText(inst, operation.text, clean.wechatWindow, human);
        else if (operation.kind === 'image') {
          await pasteImage(inst, operation.mimeType, operation.imageBuf, clean.wechatWindow, human);
          await sleep(DRAFT_IMAGE_SETTLE_MS);
        } else {
          const info = await deps.wechatWindowInfo(inst);
          const win = clean.wechatWindow;
          // Target the chat history, not a toolbar or the editor's send button.
          const dropX = Math.max(clean.editorRegion.x + 50, Math.round(win.x + win.width * .55));
          const dropY = Math.round(win.y + win.height * .45);
          if (dropX >= win.x + win.width || dropY >= clean.editorRegion.y || human()) return blocked(human() ? 'human_in_control' : 'video_drop_unverified');
          try {
            await stageVideo(inst, { path: operation.path, display: info.display, window: win, dropX, dropY,
              maxBytes: MAX_VIDEO_SEND_BYTES, allowedRoots: state.videoPathRoots, sha256: operation.sha256 });
          } catch (e) {
            if (e instanceof VideoSendError && e.dispatched === 'no' && e.code !== 'wechat_not_focused') return failed(e.code);
            throw e;
          }
          await sleep(600);
          if (operation.sha256) {
            const probe = await (deps.probeFileInInstance ?? probeFileInInstance)(inst, {
              path: operation.path, allowedRoots: state.videoPathRoots, maxBytes: MAX_VIDEO_SEND_BYTES, kind: 'video',
            });
            if (probe.sha256 !== operation.sha256 || probe.resolvedPath !== operation.path) return blocked('video_file_changed');
          }
        }

        const draft = await capture();
        if (!sameChat(clean, draft)) return blocked('session_changed_during_send');
        if (editorEmpty(draft)) return blocked('draft_unconfirmed');
        if (human()) return blocked('human_in_control');
        await checkDesktop(inst);
        const maxSamples = Math.max(1, deps.confirmMaxSamples ?? DEFAULT_CONFIRM_MAX_SAMPLES);
        const sampleDelay = deps.confirmSampleDelayMs ?? DEFAULT_CONFIRM_SAMPLE_DELAY_MS;
        let matching = false;
        for (let i = 0; i < maxSamples; i++) {
          if (i > 0 && sampleDelay > 0) await sleep(sampleDelay);
          const cmp = compareSessionFingerprints(draft, await capture(), { editorMaxDiffPixels: state.editorMaxDiffPixels });
          if (cmp.match) { matching = true; break; }
          if (cmp.reason !== 'editor_fingerprint_mismatch') return blocked(cmp.reason ?? 'session_changed_during_send');
        }
        if (!matching) return blocked('editor_fingerprint_mismatch');
        // The last screenshot sample follows the read-only window probe; the Return script guards focus again.
        if (human()) return blocked('human_in_control');
        trigger = 'unknown';
        state.rateLimiter.recordSend();
        try {
          await pressReturn(inst, draft.wechatWindow);
        } catch (e) {
          if (e instanceof InputCommandError && e.dispatched === 'no') return blocked(e.code);
          return blocked('send_uncertain_no_retry', trigger);
        }
        trigger = true;
        const settle = deps.postSendSettleMs ?? DEFAULT_POST_SEND_SETTLE_MS;
        if (settle > 0) await sleep(settle);
        await checkDesktop(inst);
        const after = await capture();
        if (human() || !sameChat(draft, after) || !editorEmpty(after)) return blocked('send_unconfirmed', trigger);
        return operation.kind === 'video'
          ? { state: 'dispatched', dispatched: true, return_dispatched: true, send_verified: false, stage: 'drag_dispatched' }
          : { state: 'sent', return_dispatched: true, send_verified: true };
      });
    } catch (e) {
      if (!desktopTouched && isInputBusy(e)) return { reason: 'input_busy', retryAfterMs: 250 };
      const code = e instanceof InputCommandError || e instanceof VideoSendError ? e.code : 'operation_uncertain';
      if (
        e instanceof InputCommandError &&
        e.code === 'input_precondition_failed' &&
        e.dispatched === 'no'
      ) {
        const delayMs = retry ? PRECONDITION_RETRY_DELAYS_MS[retry.attempt] : undefined;
        if (retry && delayMs !== undefined) {
          retry.attempt += 1;
          return { reason: 'desktop_not_ready', retryAfterMs: delayMs };
        }
        // 已确认没有按下发送：只让本条失败，不暂停后续队列
        return failed(code);
      }
      return desktopTouched ? blocked(code, trigger !== 'no' ? trigger :
        e instanceof InputCommandError || e instanceof VideoSendError ? e.dispatched : 'unknown') : failed('operation_failed');
    } finally {
      if (sending) sendInProgress = false;
    }
  };

  // Capture only normalized payloads; do not retain the JSON-RPC request or base64 source string.
  const queueExecution = (id: string, username: string, operation: Operation, handlers: OpenChatDeps, tool: string) => {
    const retryState: PreconditionRetryState = { attempt: 0 };
    return async () => {
      const started = state.now();
      const outcome = await execute(id, username, operation, handlers, retryState);
      if (!('retryAfterMs' in outcome)) auditWrite({ tool, instance_id: id,
        result: outcome.state === 'blocked' ? 'error' : outcome.state === 'failed' ? 'rejected' : 'ok',
        error: 'error' in outcome ? outcome.error : undefined, duration_ms: state.now() - started });
      return outcome;
    };
  };

  const instructions = state.allowWrite
    ? 'MCP server for WechatOnCloud with write tools enabled. Queue tools open WeChat conversations by username and may send without human review; obtain explicit user approval before enqueuing a send. Poll woc_queue_status for outcomes. Do not retry blocked or uncertain sends. Always check fresh screenshots before clicking. Stopped instances are never started.'
    : 'Read-only MCP server for WechatOnCloud (WOC). Never assumes stopped instances can be started; check runtime state first.';

  const scopeError = (error: string, detail?: string) =>
    jsonTextResult({ ok: false, error, ...(detail ? { detail } : {}) }, true);

  // 会话级 token：工具白名单、实例/账号/会话强制绑定；越界一律拒绝。
  const checkScope = (scope: AgentScope, toolName: string, args: Record<string, unknown>): ToolResult | null => {
    if (!scope.tools.has(toolName)) {
      return scopeError('tool_forbidden', `tool is not available in ${scope.mode} mode`);
    }
    if (args.instance_id !== scope.instance) {
      return scopeError('scope_violation', 'instance_id does not match token');
    }
    if (typeof args.account === 'string' && args.account !== scope.wxid) {
      return scopeError('scope_violation', 'account does not match token');
    }
    const readTools = toolName === 'woc_get_messages' || toolName === 'woc_search_messages' ||
      toolName === 'woc_get_chat_members' || toolName === 'woc_get_media';
    if (readTools) {
      if (args.chat !== scope.chat) {
        return scopeError('scope_violation', 'chat does not match token');
      }
      // 服务端强制使用绑定的 wxid，不接受客户端自填
      args.account = scope.wxid;
    }
    return null;
  };

  const callTool = async (toolName: string, rawArgs: unknown, origin?: string, scope?: AgentScope): Promise<ToolResult> => {
    const args: Record<string, unknown> =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
    if (scope) {
      const denied = checkScope(scope, toolName, args);
      if (denied) return denied;
    }
    const t0 = state.now();
    let logInstanceId = '-';

    if (toolName === 'woc_get_media' && state.allowDbRead) {
      const id = requireInstanceId(args);
      logInstanceId = id;
      if (!dbInstanceAllowed(id)) {
        log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=instance_forbidden`);
        return jsonTextResult({ ok: false, error: 'instance_forbidden', instance_id: id }, true);
      }
      const inst = deps.findInstance(id);
      if (!inst) {
        log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=not_found`);
        return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
      }
      const chat = typeof args.chat === 'string' && args.chat.trim() ? args.chat.trim() : '';
      const localId = typeof args.local_id === 'number' ? Math.floor(args.local_id) : 0;
      const account = typeof args.account === 'string' && args.account.trim() ? args.account.trim() : undefined;
      if (!chat || !localId) {
        return jsonTextResult({ ok: false, error: 'invalid_argument', message: 'chat and local_id are required' }, true);
      }
      if (!dbRate(id, chat)) {
        log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=rate_limited`);
        return jsonTextResult({ ok: false, error: 'rate_limited', instance_id: id }, true);
      }
      if (args.base64 !== undefined && typeof args.base64 !== 'boolean') {
        return jsonTextResult({ ok: false, error: 'invalid_argument', message: 'base64 must be a boolean' }, true);
      }
      const wantBase64 = args.base64 === true;
      const meta = await (deps.locateMedia ?? msgdbMediaLocate)(inst, chat, localId, account);
      if (!meta.ok) {
        log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false error=${meta.error}`);
        return jsonTextResult({ ok: false, error: meta.error || 'media_failed', message: meta.message }, true);
      }
      const mediaId = signMediaId(deps.mcpToken ?? '', {
        chat,
        local_id: localId,
        file_md5: String(meta.file_md5 ?? ''),
        kind: String(meta.kind ?? ''),
        create_time: Number(meta.create_time ?? 0),
      });
      const result: Record<string, unknown> = {
        ok: true,
        chat,
        local_id: localId,
        kind: meta.kind,
        variant: meta.variant,
        size: meta.size,
        mime: meta.mime,
        create_time: meta.create_time,
        media_id: mediaId,
        // 绝对地址（带 origin）才能被 MCP 客户端直接 GET；没推导出 origin 时退回相对路径
        url: mediaId ? `${origin ?? ''}/api/instances/${id}/media?id=${mediaId}` : undefined,
      };
      if (wantBase64) {
        if (typeof meta.size === 'number' && meta.size > MAX_MEDIA_BASE64_BYTES) {
          log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false error=media_too_large`);
          return jsonTextResult({ ok: false, error: 'media_too_large', message: `media exceeds ${MAX_MEDIA_BASE64_BYTES} bytes` }, true);
        }
        if (typeof meta.path !== 'string') {
          log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false error=media_bad_meta`);
          return jsonTextResult({ ok: false, error: 'media_bad_meta' }, true);
        }
        let bytes: Buffer | null;
        try {
          bytes = deps.readMediaBytes
            ? await deps.readMediaBytes(inst, meta.path)
            : await readMediaFileBytes(inst, meta.path, MAX_MEDIA_BASE64_BYTES);
        } catch (e: any) {
          const error = e?.message === 'media_too_large' ? 'media_too_large' : 'media_not_downloaded';
          log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false error=${error}`);
          return jsonTextResult({ ok: false, error }, true);
        }
        if (!bytes) {
          log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false error=media_not_downloaded`);
          return jsonTextResult({ ok: false, error: 'media_not_downloaded', message: 'media is not available in the instance' }, true);
        }
        if (bytes.length > MAX_MEDIA_BASE64_BYTES) {
          log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false error=media_too_large`);
          return jsonTextResult({ ok: false, error: 'media_too_large', message: `media exceeds ${MAX_MEDIA_BASE64_BYTES} bytes` }, true);
        }
        result.base64 = bytes.toString('base64');
        result.encoding = 'base64';
        result.bytes = bytes.length;
      }
      log(`[mcp] tool=${toolName} instanceId=${id} chat_hash=${createHash('sha256').update(chat).digest('hex').slice(0, 12)} durationMs=${state.now() - t0} ok=true`);
      return jsonTextResult(result, false);
    }

    const tool = toolsByName.get(toolName);
    if (!tool) return jsonTextResult({ ok: false, error: 'unknown_tool', tool: toolName }, true);
    const isWriteTool = tool.annotations?.readOnlyHint === false;

    try {
      switch (toolName) {
        case 'woc_queue_status':
        case 'woc_queue_cancel':
        case 'woc_queue_resume':
        case 'woc_open_chat':
        case 'woc_queue_send': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          if (!dbInstanceAllowed(id)) return jsonTextResult({ ok: false, error: 'instance_forbidden' }, true);
          const inst = deps.findInstance(id);
          if (!inst) return jsonTextResult({ ok: false, error: 'instance_not_found' }, true);
          const unsupported = unsupportedApp(toolName, inst, t0, isWriteTool);
          if (unsupported) return unsupported;
          const idArg = (key: 'job_id' | 'blocked_job_id'): string => {
            const value = args[key];
            if (typeof value !== 'string' || !/^[0-9a-f]{32}$/.test(value)) throw new Error(`invalid_argument: invalid ${key}`);
            return value;
          };
          if (toolName === 'woc_queue_status') {
            const jobId = args.job_id === undefined ? undefined : idArg('job_id');
            if (scope) {
              if (!jobId) return jsonTextResult({ ok: false, error: 'job_id_required' }, true);
              if (!scope.ownsJob(jobId)) return jsonTextResult({ ok: false, error: 'job_not_found' }, true);
            }
            const view = queue.status(id, jobId);
            return jsonTextResult(scope ? redactScopedJobView(view) : view);
          }
          if (toolName === 'woc_queue_cancel') {
            const jobId = idArg('job_id');
            if (scope && !scope.ownsJob(jobId)) return jsonTextResult({ ok: false, error: 'job_not_found' }, true);
            const view = queue.cancel(id, jobId);
            return jsonTextResult(scope ? redactScopedJobView(view) : view);
          }
          if (toolName === 'woc_queue_resume') {
            const blockedJobId = idArg('blocked_job_id');
            if (scope) {
              if (!scope.ownsJob(blockedJobId)) return jsonTextResult({ ok: false, error: 'job_not_found' }, true);
              const view = queue.jobStatus(id, blockedJobId);
              if (!view.ok) return jsonTextResult(view, true);
              if (view.state !== 'blocked' || view.dispatched !== 'no' || view.error !== 'human_in_control' ||
                  view.paused !== true || view.blocked_job_id !== blockedJobId) {
                return jsonTextResult({
                  ok: false,
                  error: 'resume_forbidden',
                  message: 'agent may only resume human_in_control with dispatched=no',
                }, true);
              }
            }
            const human = humanInControl(inst);
            const resumed = human ?? queue.resume(id, blockedJobId);
            return jsonTextResult(scope ? redactScopedJobView(resumed) : resumed);
          }

          const username = args.username;
          if (typeof username !== 'string' || !/^[^\s\u0000-\u001f\u007f]{1,256}$/u.test(username)) throw new Error('invalid_argument: invalid username');
          const key = args.request_id;
          if (key !== undefined && (typeof key !== 'string' || !/^[^\s\u0000-\u001f\u007f]{1,128}$/u.test(key))) {
            throw new Error('invalid_argument: invalid request_id');
          }
          const kind = toolName === 'woc_open_chat' ? 'open' : args.kind;
          if (kind !== 'text' && kind !== 'image' && kind !== 'video' && toolName !== 'woc_open_chat') {
            throw new Error('invalid_argument: kind must be text, image, or video');
          }
          if (scope) {
            if (username !== scope.chat) {
              return jsonTextResult({ ok: false, error: 'scope_violation', detail: 'username does not match token' }, true);
            }
            if (toolName === 'woc_queue_send' && kind !== 'text' && !scope.allowMedia) {
              return jsonTextResult({ ok: false, error: 'tool_forbidden', detail: 'media sending is disabled for this chat' }, true);
            }
          }
          const payloadKeys = kind === 'open' ? [] : kind === 'text' ? ['kind', 'text'] :
            kind === 'image' ? ['kind', 'mime_type', 'image_base64'] : ['kind', 'path', 'file_token'];
          if (Object.keys(args).some((arg) => !['instance_id', 'username', 'request_id', ...payloadKeys].includes(arg))) {
            throw new Error('invalid_argument: unexpected argument for this operation');
          }

          let operation: Operation;
          let token: string | undefined;
          const digest = key === undefined ? undefined : createHash('sha256').update(JSON.stringify([kind, username]));
          if (kind === 'text') {
            if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > MAX_DRAFT_TEXT_CHARS || args.text.includes('\0')) {
              throw new Error(`invalid_argument: text must be non-empty (up to ${MAX_DRAFT_TEXT_CHARS} characters)`);
            }
            operation = { kind, text: args.text };
            digest?.update(args.text);
          } else if (kind === 'image') {
            operation = { kind, ...parseQueueImageArgs(args) };
            digest?.update(operation.mimeType).update(operation.imageBuf);
          } else if (kind === 'video') {
            if ((args.path === undefined) === (args.file_token === undefined)) throw new Error('invalid_argument: provide exactly one of path or file_token');
            if (args.path !== undefined && (typeof args.path !== 'string' || !args.path.startsWith('/') || args.path.length > 1024 || /[\u0000-\u001f\u007f]/.test(args.path))) {
              throw new Error('invalid_argument: invalid path');
            }
            if (args.file_token !== undefined && (typeof args.file_token !== 'string' || !/^[a-f0-9]{32}$/.test(args.file_token))) {
              throw new Error('invalid_argument: invalid file_token');
            }
            token = args.file_token as string | undefined;
            operation = { kind, path: (args.path as string | undefined) ?? '' };
            digest?.update(token ? `token:${token}` : operation.path);
          } else {
            operation = { kind: 'open' };
          }
          const bytes = operation.kind === 'image' ? operation.imageBuf.length : 0;
          const permit = scope ? agentSessions.reserveSend(scope.sid) : null;
          if (permit && !permit.ok) return jsonTextResult({ ok: false, error: permit.error }, true);
          let result: ReturnType<typeof queue.enqueue>;
          try {
            result = queue.enqueue(id, operation.kind, bytes, digest ? { key: key as string, digest: digest.digest('hex') } : undefined, () => {
              if (token && operation.kind === 'video') {
                const got = state.videoStore.consume(token, id);
                if ('error' in got) return { ok: false, error: got.error };
                if (got.entry.kind !== 'video') return { ok: false, error: 'unsupported_video_content' };
                operation.path = got.entry.path;
                operation.sha256 = got.entry.sha256;
              }
              return { ok: true, run: queueExecution(id, username, operation, chat!, toolName) };
            });
          } catch (e) {
            if (scope) agentSessions.releaseSend(scope.sid);
            throw e;
          }
          if (scope && !result.ok) agentSessions.releaseSend(scope.sid);
          if (scope && result.ok) {
            // request_id 去重是实例级的：撞到别的会话已有任务时不能把它认领过来
            if (result.duplicate && !scope.ownsJob(result.job_id)) {
              agentSessions.releaseSend(scope.sid);
              return jsonTextResult({ ok: false, error: 'request_id_conflict' }, true);
            }
            agentSessions.commitSend(scope.sid);
            scope.rememberJob(result.job_id);
          }
          return jsonTextResult(scope ? redactScopedJobView(result) : result, !result.ok);
        }
        case 'woc_health': {
          const instances = deps.listInstances();
          const [socketProxyOk, runtimes] = await Promise.all([
            deps.dockerHealthy(),
            Promise.all(instances.map((i) => deps.instanceRuntime(i))),
          ]);
          const counts = { total: instances.length, running: 0, stopped: 0, missing: 0 };
          for (const rt of runtimes) counts[rt]++;
          const payload = {
            ok: true,
            panel: {
              version: deps.panelVersion,
              uptime_sec: Math.round(process.uptime()),
            },
            socket_proxy_ok: socketProxyOk,
            instances: counts,
          };
          log(`[mcp] tool=${toolName} instanceId=- durationMs=${state.now() - t0} ok=true`);
          return jsonTextResult(payload);
        }

        case 'woc_list_instances': {
          const instances = deps.listInstances();
          const out = await Promise.all(
            instances.map(async (inst) => {
              const runtime = await deps.instanceRuntime(inst);
              const [uptimeSec, memoryMB] =
                runtime === 'running'
                  ? await Promise.all([deps.instanceUptimeSec(inst), deps.instanceMemoryMB(inst)])
                  : [null, null];
              return {
                ...publicInstance(inst),
                runtime,
                instance_stopped: runtime !== 'running',
                uptime_sec: uptimeSec !== null ? Math.round(uptimeSec) : null,
                memory_mb: memoryMB,
                active_vnc_viewers: deps.activeVncViewerCount(inst.id),
                control_lock: deps.getControlLock(inst.id),
              };
            }),
          );
          log(`[mcp] tool=${toolName} instanceId=- count=${out.length} durationMs=${state.now() - t0} ok=true`);
          return jsonTextResult({ ok: true, instances: out });
        }

        case 'woc_instance_status': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const inst = deps.findInstance(id);
          if (!inst) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=not_found`);
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const runtime = await deps.instanceRuntime(inst);
          const limits = deps.effectiveLimits(inst);
          const viewers = deps.activeVncViewerCount(inst.id);
          const controlLock = deps.getControlLock(inst.id);
          const activeSession = deps.hasActiveSession(inst.id);

          if (runtime !== 'running') {
            const payload = {
              ok: true,
              instance: publicInstance(inst),
              runtime,
              instance_stopped: true,
              uptime_sec: null,
              memory_mb: null,
              watchdog_limits_mb: limits,
              vnc_http_healthy: false,
              wechat: null,
              active_vnc_viewers: viewers,
              control_lock: controlLock,
              has_active_session: activeSession,
              message: 'Instance is not running; MCP does not start stopped containers.',
            };
            log(`[mcp] tool=${toolName} instanceId=${id} runtime=${runtime} durationMs=${state.now() - t0} ok=true`);
            return jsonTextResult(payload);
          }

          const [uptimeSec, memoryMB, vncHealthy, wx] = await Promise.all([
            deps.instanceUptimeSec(inst),
            deps.instanceMemoryMB(inst),
            deps.instanceHttpHealthy(inst),
            deps.wechatStatus(inst),
          ]);
          const payload = {
            ok: true,
            instance: publicInstance(inst),
            runtime,
            instance_stopped: false,
            uptime_sec: uptimeSec !== null ? Math.round(uptimeSec) : null,
            memory_mb: memoryMB,
            watchdog_limits_mb: limits,
            vnc_http_healthy: vncHealthy,
            wechat: wx,
            active_vnc_viewers: viewers,
            control_lock: controlLock,
            has_active_session: activeSession,
          };
          log(`[mcp] tool=${toolName} instanceId=${id} runtime=running durationMs=${state.now() - t0} ok=true`);
          return jsonTextResult(payload);
        }

        case 'woc_get_logs': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const inst = deps.findInstance(id);
          if (!inst) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=not_found`);
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          let tail = DEFAULT_LOG_TAIL;
          if (args.tail !== undefined) {
            if (typeof args.tail !== 'number' || !Number.isInteger(args.tail) || args.tail < 1) {
              throw new Error(`invalid_argument: tail must be an integer between 1 and ${MAX_LOG_TAIL}`);
            }
            tail = Math.min(args.tail, MAX_LOG_TAIL);
          }
          const includeHistory = args.include_history === true;
          const range = typeof args.range === 'string' ? args.range : '24h';
          if (includeHistory && !DIAG_RANGES[range]) {
            throw new Error('invalid_argument: range must be one of 24h, 7d, 30d, 1y');
          }

          const runtime = await deps.instanceRuntime(inst);
          let live: string | null = null;
          let liveTruncated = false;
          if (runtime === 'running') {
            const rawLive = (await deps.instanceLogs(inst, tail)).trimEnd();
            const capped = truncateTailBytes(rawLive, MAX_LOG_BYTES);
            live = capped.text;
            liveTruncated = capped.truncated;
          }

          let history: string | undefined;
          let historyTruncated: boolean | undefined;
          if (includeHistory) {
            const since = state.now() - rangeToMs(range);
            const filtered = filterSince(deps.readInstanceLog(inst.id), since).trimEnd();
            const capped = truncateTailBytes(filtered, MAX_LOG_BYTES);
            history = capped.text;
            historyTruncated = capped.truncated;
          }

          const payload = {
            ok: true,
            instance_id: inst.id,
            runtime,
            instance_stopped: runtime !== 'running',
            tail,
            live,
            live_truncated: liveTruncated,
            ...(includeHistory ? { range, history, history_truncated: historyTruncated } : {}),
          };
          log(`[mcp] tool=${toolName} instanceId=${id} runtime=${runtime} tail=${tail} durationMs=${state.now() - t0} ok=true`);
          return jsonTextResult(payload);
        }

        case 'woc_list_files': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const inst = deps.findInstance(id);
          if (!inst) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=not_found`);
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const runtime = await deps.instanceRuntime(inst);
          if (runtime !== 'running') {
            log(`[mcp] tool=${toolName} instanceId=${id} runtime=${runtime} durationMs=${state.now() - t0} ok=false reason=instance_stopped`);
            return jsonTextResult({
              ok: false,
              error: 'instance_stopped',
              instance_id: inst.id,
              runtime,
              message: 'Instance is not running; cannot list ~/Desktop files without starting the container.',
            });
          }
          const files = await deps.listInstanceFiles(inst);
          log(`[mcp] tool=${toolName} instanceId=${id} files=${files.length} durationMs=${state.now() - t0} ok=true`);
          return jsonTextResult({
            ok: true,
            instance_id: inst.id,
            directory: '~/Desktop',
            files,
          });
        }

        case 'woc_window_info': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const inst = deps.findInstance(id);
          if (!inst) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=not_found`);
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const runtime = await deps.instanceRuntime(inst);
          if (runtime !== 'running') {
            log(`[mcp] tool=${toolName} instanceId=${id} runtime=${runtime} durationMs=${state.now() - t0} ok=false reason=instance_stopped`);
            return jsonTextResult({
              ok: false,
              error: 'instance_stopped',
              instance_id: inst.id,
              runtime,
              message: 'Instance is not running; cannot query X11 window info without starting the container.',
            });
          }
          const info = await deps.wechatWindowInfo(inst);
          log(
            `[mcp] tool=${toolName} instanceId=${id} display=${info.displayWidth}x${info.displayHeight} hasWechat=${Boolean(info.wechatWindow)} durationMs=${state.now() - t0} ok=true`,
          );
          return jsonTextResult({
            ok: true,
            instance_id: inst.id,
            display_width: info.displayWidth,
            display_height: info.displayHeight,
            wechat_window: info.wechatWindow,
          });
        }

        case 'woc_screenshot': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const opts = parseScreenshotArgs(args);
          const inst = deps.findInstance(id);
          if (!inst) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=not_found`);
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const runtime = await deps.instanceRuntime(inst);
          if (runtime !== 'running') {
            log(`[mcp] tool=${toolName} instanceId=${id} runtime=${runtime} durationMs=${state.now() - t0} ok=false reason=instance_stopped`);
            return jsonTextResult({
              ok: false,
              error: 'instance_stopped',
              instance_id: inst.id,
              runtime,
              message: 'Instance is not running; cannot capture screenshot without starting the container.',
            });
          }
          const shot = await deps.captureInstanceScreenshot(inst, opts);
          const regionLabel = shot.crop
            ? `${shot.crop.x},${shot.crop.y},${shot.crop.width}x${shot.crop.height}`
            : 'full';
          // Privacy: log metadata ONLY — never log image bytes or base64 data.
          log(
            `[mcp] tool=${toolName} instanceId=${id} region=${regionLabel} dims=${shot.imageWidth}x${shot.imageHeight} bytes=${shot.bytes} durationMs=${shot.durationMs} ok=true`,
          );
          return {
            content: [
              {
                type: 'image' as const,
                data: shot.png.toString('base64'),
                mimeType: 'image/png',
              },
              {
                type: 'text' as const,
                text: JSON.stringify({
                  ok: true,
                  instance_id: inst.id,
                  display_width: shot.displayWidth,
                  display_height: shot.displayHeight,
                  image_width: shot.imageWidth,
                  image_height: shot.imageHeight,
                  bytes: shot.bytes,
                  max_width: shot.maxWidth,
                  crop: shot.crop,
                  wechat_window: shot.wechatWindow,
                }),
              },
            ],
          };
        }

        // ---------- Read-only chat database tools (gated by MCP_ALLOW_DB_READ=1) ----------
        case 'woc_db_status': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          if (!dbInstanceAllowed(id)) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=instance_forbidden`);
            return jsonTextResult({ ok: false, error: 'instance_forbidden', instance_id: id }, true);
          }
          const inst = deps.findInstance(id);
          if (!inst) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=not_found`);
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const res = await msgdbStatus(inst);
          auditDb(toolName, inst.id, undefined, res, state.now() - t0);
          return jsonTextResult(res, !res.ok);
        }

        case 'woc_list_chats':
        case 'woc_get_messages':
        case 'woc_search_messages':
        case 'woc_list_contacts':
        case 'woc_get_media':
        case 'woc_get_chat_members': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          if (!dbInstanceAllowed(id)) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=instance_forbidden`);
            return jsonTextResult({ ok: false, error: 'instance_forbidden', instance_id: id }, true);
          }
          const inst = deps.findInstance(id);
          if (!inst) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=not_found`);
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const account = typeof args.account === 'string' && args.account.trim() ? args.account.trim() : undefined;
          const chat = typeof args.chat === 'string' && args.chat.trim() ? args.chat.trim() : undefined;

          if (!dbRate(id, chat)) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=rate_limited`);
            return jsonTextResult({ ok: false, error: 'rate_limited', instance_id: id }, true);
          }

          const argv: string[] = [];
          if (account) argv.push('--account', account);
          let command: 'chats' | 'messages' | 'search' | 'contacts' | 'members';

          if (toolName === 'woc_list_chats') {
            command = 'chats';
            argv.push('--limit', String(clampNumber(args.limit, 50, 200)));
            if (typeof args.before_sort_ts === 'number') argv.push('--before-sort-ts', String(args.before_sort_ts));
            if (args.unread_only === true) argv.push('--unread-only');
            if (args.include_hidden === true) argv.push('--include-hidden');
          } else if (toolName === 'woc_get_messages') {
            if (!chat) return jsonTextResult({ ok: false, error: 'invalid_argument', message: 'chat is required' }, true);
            command = 'messages';
            argv.push(chat, '--limit', String(clampNumber(args.limit, 50, 200)));
            if (typeof args.before_local_id === 'number') argv.push('--before-local-id', String(args.before_local_id));
            if (typeof args.after_local_id === 'number') argv.push('--after-local-id', String(args.after_local_id));
          } else if (toolName === 'woc_search_messages') {
            const query = typeof args.query === 'string' ? args.query.trim() : '';
            if (query.length < 2) {
              return jsonTextResult({ ok: false, error: 'invalid_argument', message: 'query needs at least 2 characters' }, true);
            }
            command = 'search';
            argv.push(query, '--limit', String(clampNumber(args.limit, 20, 50)));
            if (chat) argv.push('--chat', chat);
            if (typeof args.since === 'number') argv.push('--since', String(args.since));
          } else if (toolName === 'woc_list_contacts') {
            const query = typeof args.query === 'string' ? args.query.trim() : '';
            if (query.length < 2) {
              return jsonTextResult({ ok: false, error: 'invalid_argument', message: 'query needs at least 2 characters' }, true);
            }
            command = 'contacts';
            argv.push(query, '--limit', String(clampNumber(args.limit, 20, 50)));
          } else {
            if (!chat) return jsonTextResult({ ok: false, error: 'invalid_argument', message: 'chat is required' }, true);
            command = 'members';
            argv.push(chat);
          }

          let res = await msgdbQuery(inst, command, argv);
          if (res.ok) res = capDbResponse(res);
          auditDb(toolName, inst.id, chat, res, state.now() - t0);
          return jsonTextResult(res, !res.ok);
        }

        // ---------- Controlled write tools (gated by MCP_ALLOW_WRITE=1) ----------
        case 'woc_read_clipboard_image': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const inst = deps.findInstance(id);
          if (!inst) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=not_found`);
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const runtime = await deps.instanceRuntime(inst);
          if (runtime !== 'running') {
            log(`[mcp] tool=${toolName} instanceId=${id} runtime=${runtime} durationMs=${state.now() - t0} ok=false reason=instance_stopped`);
            return jsonTextResult({
              ok: false,
              error: 'instance_stopped',
              instance_id: inst.id,
              runtime,
              message: 'Instance is not running; cannot read clipboard image without starting the container.',
            });
          }
          if (!deps.readClipboardImage) {
            throw new Error('clipboard image reader not configured');
          }
          let png: Buffer;
          try {
            png = await deps.readClipboardImage(inst);
          } catch (e: any) {
            const msg = e instanceof Error ? e.message : String(e);
            if (/没有.*图片/.test(msg)) {
              log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=no_clipboard_image`);
              return jsonTextResult({
                ok: false,
                error: 'no_clipboard_image',
                instance_id: inst.id,
                message: 'No PNG image is currently in the instance clipboard; right-click an image in the app and choose Copy first.',
              });
            }
            throw e;
          }
          if (png.length > MAX_CLIPBOARD_IMAGE_RETURN_BYTES) {
            log(`[mcp] tool=${toolName} instanceId=${id} bytes=${png.length} durationMs=${state.now() - t0} ok=false reason=image_too_large`);
            return jsonTextResult({
              ok: false,
              error: 'image_too_large',
              instance_id: inst.id,
              bytes: png.length,
              max_bytes: MAX_CLIPBOARD_IMAGE_RETURN_BYTES,
              message: `Clipboard image (${png.length} bytes) exceeds MCP return limit (${MAX_CLIPBOARD_IMAGE_RETURN_BYTES} bytes).`,
            });
          }
          const hasIhdr = png.length >= 24 && png.toString('ascii', 12, 16) === 'IHDR';
          const width = hasIhdr ? png.readUInt32BE(16) : null;
          const height = hasIhdr ? png.readUInt32BE(20) : null;
          log(`[mcp] tool=${toolName} instanceId=${id} size=${width ?? '?'}x${height ?? '?'} bytes=${png.length} durationMs=${state.now() - t0} ok=true`);
          return {
            content: [
              {
                type: 'image' as const,
                data: png.toString('base64'),
                mimeType: 'image/png',
              },
              {
                type: 'text' as const,
                text: JSON.stringify({
                  ok: true,
                  instance_id: inst.id,
                  mime_type: 'image/png',
                  width,
                  height,
                  bytes: png.length,
                }),
              },
            ],
          };
        }

        case 'woc_read_clipboard_text': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const inst = deps.findInstance(id);
          if (!inst) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=not_found`);
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const runtime = await deps.instanceRuntime(inst);
          if (runtime !== 'running') {
            log(`[mcp] tool=${toolName} instanceId=${id} runtime=${runtime} durationMs=${state.now() - t0} ok=false reason=instance_stopped`);
            return jsonTextResult({
              ok: false,
              error: 'instance_stopped',
              instance_id: inst.id,
              runtime,
              message: 'Instance is not running; cannot read clipboard text without starting the container.',
            });
          }
          if (!deps.readClipboardText) {
            throw new Error('clipboard text reader not configured');
          }
          let clip: ClipboardTextResult;
          try {
            clip = await deps.readClipboardText(inst);
          } catch (e: any) {
            const msg = e instanceof Error ? e.message : String(e);
            if (/没有.*文本/.test(msg)) {
              log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=no_clipboard_text`);
              return jsonTextResult({
                ok: false,
                error: 'no_clipboard_text',
                instance_id: inst.id,
                message: 'No text is currently in the instance clipboard; copy text inside the app first.',
              });
            }
            throw e;
          }
          log(`[mcp] tool=${toolName} instanceId=${id} bytes=${clip.bytes} truncated=${clip.truncated} durationMs=${state.now() - t0} ok=true`);
          return jsonTextResult({
            ok: true,
            instance_id: inst.id,
            text: clip.text,
            bytes: clip.bytes,
            truncated: clip.truncated,
            max_bytes: clip.maxBytes,
          });
        }

        case 'woc_list_videos': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          let limit = DEFAULT_VIDEO_LIST_LIMIT;
          if (args.limit !== undefined) {
            if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > MAX_VIDEO_LIST_LIMIT) {
              throw new Error(`invalid_argument: limit must be an integer between 1 and ${MAX_VIDEO_LIST_LIMIT}`);
            }
            limit = args.limit;
          }
          const inst = deps.findInstance(id);
          if (!inst) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=not_found`);
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const unsupported = unsupportedApp(toolName, inst, t0, false);
          if (unsupported) return unsupported;
          const runtime = await deps.instanceRuntime(inst);
          if (runtime !== 'running') {
            log(`[mcp] tool=${toolName} instanceId=${id} runtime=${runtime} durationMs=${state.now() - t0} ok=false reason=instance_stopped`);
            return jsonTextResult({
              ok: false,
              error: 'instance_stopped',
              instance_id: inst.id,
              runtime,
              message: 'Instance is not running; cannot list videos without starting the container.',
            });
          }
          if (!deps.listWechatVideos) {
            throw new Error('video listing not configured');
          }
          const items = await deps.listWechatVideos(inst, limit);
          log(`[mcp] tool=${toolName} instanceId=${id} count=${items.length} durationMs=${state.now() - t0} ok=true`);
          return jsonTextResult({
            ok: true,
            instance_id: inst.id,
            count: items.length,
            limit,
            videos: items.map((v) => ({
              video_id: v.videoId,
              status: v.status,
              size_bytes: v.sizeBytes,
              has_thumbnail: v.hasThumbnail,
              modified_at: v.modifiedAt,
            })),
          });
        }

        case 'woc_inspect_video': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          let videoId: string | undefined;
          if (args.video_id !== undefined) {
            if (typeof args.video_id !== 'string') {
              throw new Error('invalid_argument: video_id must be a string');
            }
            const trimmed = args.video_id.trim();
            if (trimmed) videoId = trimmed;
          }
          let frames: number | undefined;
          if (args.frames !== undefined) {
            if (typeof args.frames !== 'number' || !Number.isInteger(args.frames) || args.frames < 1 || args.frames > MAX_VIDEO_FRAMES) {
              throw new Error(`invalid_argument: frames must be an integer between 1 and ${MAX_VIDEO_FRAMES}`);
            }
            frames = args.frames;
          }
          let maxWidth: number | undefined;
          if (args.max_width !== undefined) {
            if (
              typeof args.max_width !== 'number' ||
              !Number.isInteger(args.max_width) ||
              args.max_width < MIN_VIDEO_MAX_WIDTH ||
              args.max_width > MAX_VIDEO_MAX_WIDTH
            ) {
              throw new Error(
                `invalid_argument: max_width must be an integer between ${MIN_VIDEO_MAX_WIDTH} and ${MAX_VIDEO_MAX_WIDTH}`,
              );
            }
            maxWidth = args.max_width;
          }
          const inst = deps.findInstance(id);
          if (!inst) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=not_found`);
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const unsupported = unsupportedApp(toolName, inst, t0, false);
          if (unsupported) return unsupported;
          const runtime = await deps.instanceRuntime(inst);
          if (runtime !== 'running') {
            log(`[mcp] tool=${toolName} instanceId=${id} runtime=${runtime} durationMs=${state.now() - t0} ok=false reason=instance_stopped`);
            return jsonTextResult({
              ok: false,
              error: 'instance_stopped',
              instance_id: inst.id,
              runtime,
              message: 'Instance is not running; cannot inspect video without starting the container.',
            });
          }
          if (!deps.inspectWechatVideo) {
            throw new Error('video inspection not configured');
          }
          let res: WechatVideoInspectResult;
          try {
            res = await deps.inspectWechatVideo(inst, { videoId, frames, maxWidth });
          } catch (e: any) {
            if (e instanceof VideoInspectError) {
              log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=${e.code}`);
              const isHardErr = e.code === 'invalid_video_id' || e.code === 'ffmpeg_missing' || e.code === 'video_extract_failed';
              return jsonTextResult(
                {
                  ok: false,
                  error: e.code,
                  instance_id: inst.id,
                  ...(videoId ? { video_id: videoId } : {}),
                  message: e.message,
                },
                isHardErr,
              );
            }
            throw e;
          }
          log(
            `[mcp] tool=${toolName} instanceId=${id} status=${res.videoStatus} frames=${res.frames.length} bytes=${res.totalImageBytes} durationMs=${state.now() - t0} ok=true`,
          );
          return {
            content: [
              ...res.frames.map((f) => ({
                type: 'image' as const,
                data: f.jpeg.toString('base64'),
                mimeType: 'image/jpeg',
              })),
              {
                type: 'text' as const,
                text: JSON.stringify({
                  ok: true,
                  instance_id: inst.id,
                  video_id: res.videoId,
                  video_status: res.videoStatus,
                  duration_sec: res.durationSec,
                  width: res.width,
                  height: res.height,
                  size_bytes: res.sizeBytes,
                  modified_at: res.modifiedAt,
                  frames_returned: res.frames.length,
                  frame_timestamps_sec: res.videoStatus === 'original' ? res.frames.map((f) => f.timestampSec) : [],
                  total_image_bytes: res.totalImageBytes,
                  truncated_frames: res.truncatedFrames,
                  duration_ms: res.durationMs,
                  ...(res.videoStatus === 'thumbnail_only'
                    ? {
                        hint: 'Full .mp4 is not yet downloaded in WeChat. Play the video in WeChat first, then retry woc_inspect_video.',
                      }
                    : {}),
                }),
              },
            ],
          };
        }

        case 'woc_click': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const x = Math.round(requireFiniteNumber(args, 'x'));
          const y = Math.round(requireFiniteNumber(args, 'y'));
          const displayWidth = requirePositiveInt(args, 'display_width');
          const displayHeight = requirePositiveInt(args, 'display_height');
          const buttonRaw = args.button === undefined ? 'left' : args.button;
          if (buttonRaw !== 'left' && buttonRaw !== 'right' && buttonRaw !== 'middle') {
            throw new Error('invalid_argument: button must be left, right, or middle');
          }
          const button: MouseButton = buttonRaw;
          const doubleClick = args.double_click === true;

          const inst = deps.findInstance(id);
          if (!inst) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'instance_not_found', duration_ms: state.now() - t0 });
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }

          if (x < 0 || x >= displayWidth || y < 0 || y >= displayHeight) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'coordinates_out_of_bounds', duration_ms: state.now() - t0 });
            return jsonTextResult(
              {
                ok: false,
                error: 'coordinates_out_of_bounds',
                instance_id: id,
                x,
                y,
                display_width: displayWidth,
                display_height: displayHeight,
              },
              true,
            );
          }

          const guard = await checkWriteGuards(inst);
          if (!guard.ok) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: guard.error, duration_ms: state.now() - t0 });
            return jsonTextResult(guard.payload);
          }

          // Re-verify live display dimensions before clicking.
          const liveWin = await deps.wechatWindowInfo(inst);
          if (liveWin.displayWidth !== displayWidth || liveWin.displayHeight !== displayHeight) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'display_size_mismatch', duration_ms: state.now() - t0 });
            return jsonTextResult({
              ok: false,
              error: 'display_size_mismatch',
              instance_id: id,
              expected_display_width: displayWidth,
              expected_display_height: displayHeight,
              actual_display_width: liveWin.displayWidth,
              actual_display_height: liveWin.displayHeight,
            });
          }

          // Low-cost guard: block clicks inside WeChat's bottom-right Send button zone.
          if (isInSendButtonZone(x, y, liveWin.wechatWindow)) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'send_button_click_blocked', duration_ms: state.now() - t0 });
            return jsonTextResult({
              ok: false,
              error: 'send_button_click_blocked',
              instance_id: id,
              x,
              y,
              message: 'Direct clicks on the WeChat Send button are blocked. Use woc_queue_send.',
            });
          }

          if (!deps.clickInInstance) throw new Error('clickInInstance handler not configured');
          try {
            const click = deps.clickInInstance;
            const actual = await withLock(inst, async () => {
              if (humanInControl(inst)) return null;
              return click(inst, { x, y, displayWidth, displayHeight, button, doubleClick });
            });
            if (!actual) return jsonTextResult(humanInControl(inst) ?? { ok: false, error: 'human_in_control' });
            auditWrite({ tool: toolName, instance_id: id, result: 'ok', duration_ms: state.now() - t0 });
            return jsonTextResult({
              ok: true,
              instance_id: id,
              x,
              y,
              button,
              double_click: doubleClick,
              display_width: actual.displayWidth,
              display_height: actual.displayHeight,
            });
          } catch (e: any) {
            const failed = inputFailureResult(toolName, id, e, t0);
            if (failed) return failed;
            throw e;
          }
        }

        case 'woc_scroll': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const x = Math.round(requireFiniteNumber(args, 'x'));
          const y = Math.round(requireFiniteNumber(args, 'y'));
          const displayWidth = requirePositiveInt(args, 'display_width');
          const displayHeight = requirePositiveInt(args, 'display_height');
          const dirRaw = args.direction;
          if (dirRaw !== 'up' && dirRaw !== 'down' && dirRaw !== 'left' && dirRaw !== 'right') {
            throw new Error('invalid_argument: direction must be up, down, left, or right');
          }
          const direction: ScrollDirection = dirRaw;
          let clicks = 3;
          if (args.clicks !== undefined) {
            if (typeof args.clicks !== 'number' || !Number.isInteger(args.clicks) || args.clicks < 1 || args.clicks > 20) {
              throw new Error('invalid_argument: clicks must be an integer between 1 and 20');
            }
            clicks = args.clicks;
          }

          const inst = deps.findInstance(id);
          if (!inst) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'instance_not_found', duration_ms: state.now() - t0 });
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }

          if (x < 0 || x >= displayWidth || y < 0 || y >= displayHeight) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'coordinates_out_of_bounds', duration_ms: state.now() - t0 });
            return jsonTextResult(
              {
                ok: false,
                error: 'coordinates_out_of_bounds',
                instance_id: id,
                x,
                y,
                display_width: displayWidth,
                display_height: displayHeight,
              },
              true,
            );
          }

          const guard = await checkWriteGuards(inst);
          if (!guard.ok) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: guard.error, duration_ms: state.now() - t0 });
            return jsonTextResult(guard.payload);
          }

          const liveWin = await deps.wechatWindowInfo(inst);
          if (liveWin.displayWidth !== displayWidth || liveWin.displayHeight !== displayHeight) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'display_size_mismatch', duration_ms: state.now() - t0 });
            return jsonTextResult({
              ok: false,
              error: 'display_size_mismatch',
              instance_id: id,
              expected_display_width: displayWidth,
              expected_display_height: displayHeight,
              actual_display_width: liveWin.displayWidth,
              actual_display_height: liveWin.displayHeight,
            });
          }

          try {
            const scroll = deps.scrollInInstance ?? scrollInInstance;
            const actual = await withLock(inst, async () => {
              if (humanInControl(inst)) return null;
              return scroll(inst, { x, y, displayWidth, displayHeight, direction, clicks });
            });
            if (!actual) return jsonTextResult(humanInControl(inst) ?? { ok: false, error: 'human_in_control' });
            auditWrite({ tool: toolName, instance_id: id, result: 'ok', duration_ms: state.now() - t0 });
            return jsonTextResult({
              ok: true,
              instance_id: id,
              x,
              y,
              direction,
              clicks,
              display_width: actual.displayWidth,
              display_height: actual.displayHeight,
            });
          } catch (e: any) {
            const failed = inputFailureResult(toolName, id, e, t0);
            if (failed) return failed;
            throw e;
          }
        }

        case 'woc_prepare_file': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const hasUrl = args.url !== undefined;
          const hasPath = args.path !== undefined;
          if (hasUrl === hasPath) throw new Error('invalid_argument: provide exactly one of url or path');
          if (hasUrl && (typeof args.url !== 'string' || args.url.length < 8 || args.url.length > 2048)) {
            throw new Error('invalid_argument: url must be a string (8..2048 chars)');
          }
          if (hasPath && (typeof args.path !== 'string' || !args.path.startsWith('/') || args.path.length > 1024)) {
            throw new Error('invalid_argument: path must be an absolute path inside the instance');
          }
          if (args.display_name !== undefined && typeof args.display_name !== 'string') {
            throw new Error('invalid_argument: display_name must be a string');
          }
          if (scope && hasPath) {
            return jsonTextResult({ ok: false, error: 'tool_forbidden', detail: 'agent sessions must pass a public url, not an instance path' }, true);
          }

          const inst = deps.findInstance(id);
          if (!inst) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'instance_not_found', duration_ms: state.now() - t0 });
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const unsupportedPrepare = unsupportedApp(toolName, inst, t0, true);
          if (unsupportedPrepare) return unsupportedPrepare;
          const runtime = await deps.instanceRuntime(inst);
          if (runtime !== 'running') {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'instance_stopped', duration_ms: state.now() - t0 });
            return jsonTextResult({ ok: false, error: 'instance_stopped', instance_id: id, runtime }, true);
          }

          const runProbe = deps.probeFileInInstance ?? probeFileInInstance;
          const token = randomBytes(16).toString('hex');
          try {
            let inspect: FileProbeResult;
            let kind: FileKind;
            if (hasUrl) {
              const url = args.url as string;
              const name = sanitizeFileName(
                (args.display_name as string | undefined) || videoNameFromUrl(url),
                'file.bin',
              );
              kind = kindForName(name);
              const imported = await (deps.importVideoFromUrl ?? importVideoFromUrl)(url, {
                maxBytes: MAX_VIDEO_SEND_BYTES,
                allowPrivate: process.env.MCP_MEDIA_URL_ALLOW_PRIVATE === '1',
              });
              try {
                if (!deps.uploadVideoToInstance) throw new Error('uploadVideoToInstance 未配置');
                await deps.uploadVideoToInstance(
                  inst,
                  token,
                  name,
                  imported.sizeBytes,
                  createReadStream(imported.filePath) as AsyncIterable<Buffer>,
                );
              } finally {
                await unlink(imported.filePath).catch(() => {});
              }
              inspect = await runProbe(inst, {
                path: `/config/.woc-mcp/${token}/${name}`,
                allowedRoots: state.videoPathRoots,
                maxBytes: MAX_VIDEO_SEND_BYTES,
                kind,
              });
            } else {
              kind = kindForName(args.path as string);
              inspect = await runProbe(inst, {
                path: args.path as string,
                allowedRoots: state.videoPathRoots,
                maxBytes: MAX_VIDEO_SEND_BYTES,
                kind,
              });
            }

            const entry = state.videoStore.create(
              inst.id,
              inspect.resolvedPath,
              inspect.name,
              inspect.sizeBytes,
              inspect.sha256,
              kind,
              token,
            );
            auditWrite({
              tool: toolName,
              instance_id: id,
              text_length: inspect.sizeBytes,
              result: 'ok',
              duration_ms: state.now() - t0,
            });
            return jsonTextResult({
              ok: true,
              instance_id: inst.id,
              file_token: entry.token,
              kind,
              name: inspect.name,
              path: inspect.resolvedPath,
              size_bytes: inspect.sizeBytes,
              sha256: inspect.sha256,
              codec: inspect.codec,
              format: inspect.format,
              duration_sec: inspect.durationSec,
              expires_at: new Date(entry.expiresAt).toISOString(),
              message: kind === 'video' ? 'Prepared. Pass file_token to woc_queue_send with kind=video (single use, 10 min).' : 'Prepared as a generic file; only video tokens can be sent.',
            });
          } catch (e: any) {
            if (e instanceof MediaImportError) {
              auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: e.code, duration_ms: state.now() - t0 });
              return jsonTextResult({ ok: false, error: e.code, instance_id: id, detail: e.message }, true);
            }
            if (e instanceof VideoSendError) {
              auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: e.code, duration_ms: state.now() - t0 });
              return jsonTextResult({ ok: false, error: e.code, instance_id: id, detail: e.message, dispatched: 'no' }, true);
            }
            throw e;
          }
        }

        default:
          return jsonTextResult({ ok: false, error: 'unknown_tool', tool: toolName }, true);
      }
    } catch (e: any) {
      const msg = e instanceof Error ? e.message : String(e);
      if (isWriteTool) {
        auditWrite({ tool: toolName, instance_id: logInstanceId, result: 'error', error: msg, duration_ms: state.now() - t0 });
      } else {
        log(`[mcp] tool=${toolName} instanceId=${logInstanceId} durationMs=${state.now() - t0} ok=false error=${msg}`);
      }
      return jsonTextResult({ ok: false, error: msg }, true);
    }
  };

  return {
    tools: activeTools,
    instructions,
    callTool,
    close: () => { closing = true; queue.close(); },
    suspend: (instanceId: string, reason: string) => queue.suspend(instanceId, reason),
    resumeSuspended: (instanceId: string) => queue.resumeSuspended(instanceId),
    suspension: (instanceId: string) => queue.suspension(instanceId),
  };
}

// MCP_EDITOR_MAX_DIFF_PIXELS: optional calibration override for the editor fingerprint tolerance.
export function parseEditorMaxDiffEnv(raw: string | undefined): number | undefined | 'invalid' {
  if (raw === undefined || raw.trim() === '') return undefined;
  if (!/^[0-9]{1,6}$/.test(raw.trim())) return 'invalid';
  const n = Number(raw.trim());
  return n <= MAX_EDITOR_MAX_DIFF_PIXELS ? n : 'invalid';
}

function agentInstructions(scope: AgentScope): string {
  const sending = scope.mode === 'auto'
    ? 'woc_queue_send may enqueue directly without human approval; send at most one message per turn. queued or running means not sent yet; do not retry blocked or uncertain jobs.'
    : 'Observe mode: send tools are not available. Put the suggested reply in your final message.';
  return `Scoped MCP server for WechatOnCloud. This token is bound to instance ${scope.instance}, account ${scope.wxid}, chat ${scope.chat}. Read only this chat; never access other chats, accounts or instances. ${sending}`;
}

export function registerMcp(
  app: FastifyInstance,
  deps: McpDeps,
): {
  enabled: boolean;
  allowWrite: boolean;
  allowDbRead: boolean;
  agentSessions: AgentSessions | null;
  suspendAgentSends?: (instanceId: string, reason: string) => void;
  resumeAgentSends?: (instanceId: string) => void;
  agentSendSuspension?: (instanceId: string) => string | null;
} {
  const token = (deps.authToken ?? process.env.MCP_AUTH_TOKEN ?? '').trim();
  const allowWrite = deps.allowWrite !== undefined ? deps.allowWrite === true : process.env.MCP_ALLOW_WRITE === '1';
  const allowDbRead = deps.allowDbRead !== undefined ? deps.allowDbRead === true : process.env.MCP_ALLOW_DB_READ === '1';
  const log = deps.log ?? ((line: string) => console.log(line));
  // 媒体下载链接的对外 origin（见 mediaOrigin）；空 = 按请求推导
  const mediaPublicUrl = (process.env.WOC_PUBLIC_URL ?? '').trim();

  if (!token) {
    log('[mcp] disabled (MCP_AUTH_TOKEN not set)');
    return { enabled: false, allowWrite: false, allowDbRead: false, agentSessions: null };
  }

  const now = deps.now ?? (() => Date.now());
  const agentSessions = deps.agentSessions ?? new AgentSessions(token, now);
  const envEditorMax = parseEditorMaxDiffEnv(process.env.MCP_EDITOR_MAX_DIFF_PIXELS);
  if (envEditorMax === 'invalid') {
    log(`[mcp] ignoring invalid MCP_EDITOR_MAX_DIFF_PIXELS (expected integer 0..${MAX_EDITOR_MAX_DIFF_PIXELS}); using default ${DEFAULT_EDITOR_MAX_DIFF_PIXELS}`);
  }
  const editorMaxDiffPixels =
    deps.editorMaxDiffPixels !== undefined
      ? deps.editorMaxDiffPixels
      : typeof envEditorMax === 'number'
        ? envEditorMax
        : DEFAULT_EDITOR_MAX_DIFF_PIXELS;
  const videoPathRoots = (process.env.MCP_VIDEO_PATH_ROOTS ?? '/config/Desktop:/config/.woc-mcp')
    .split(':')
    .map((r) => r.trim())
    .filter((r) => r.startsWith('/') && !r.split('/').includes('..'));
  const state: McpRuntimeState = {
    allowWrite,
    allowDbRead,
    videoPathRoots: videoPathRoots.length > 0 ? videoPathRoots : ['/config/Desktop', '/config/.woc-mcp'],
    videoStore: new VideoTokenStore({ ttlMs: deps.videoTokenTtlMs, now }),
    editorMaxDiffPixels,
    rateLimiter: new WriteRateLimiter(deps.rateLimits, now),
    dbRate: new Map(),
    now,
  };

  const runner = createToolRunner(deps, state, agentSessions);
  app.addHook('onClose', async () => runner.close());

  // Reject any unexpected subpath under /mcp/* explicitly so it never falls back to SPA HTML.
  app.all('/mcp/*', async (_req, reply) => reply.code(404).send({ error: 'not found' }));

  app.all('/mcp', { bodyLimit: allowWrite ? MCP_WRITE_BODY_LIMIT_BYTES : MCP_BODY_LIMIT_BYTES }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store, max-age=0');

    if (req.method !== 'POST') {
      reply.header('Allow', 'POST');
      return reply.code(405).send({ error: 'Method Not Allowed' });
    }

    const originHeader = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
    if (!isOriginAllowed(originHeader, deps.allowedHosts)) {
      return reply.code(403).send({ error: 'Origin not allowed' });
    }

    const authHeader = Array.isArray(req.headers.authorization)
      ? req.headers.authorization[0]
      : req.headers.authorization;
    // 全局 MCP_AUTH_TOKEN 仍是全权；否则尝试会话级 scoped token。
    let scope: AgentScope | null = null;
    if (!verifyBearerToken(authHeader, token)) {
      const raw = bearerValue(authHeader);
      scope = raw ? agentSessions.verify(raw) : null;
      if (!scope) {
        reply.header('WWW-Authenticate', 'Bearer');
        return reply.code(401).send({ error: 'Unauthorized' });
      }
    }

    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return reply.code(415).send({ error: 'Content-Type must be application/json' });
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return reply.code(400).send({ error: 'Invalid JSON-RPC request body' });
    }

    const msg = req.body as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: any };
    const rpcError = (code: number, message: string, status = 200) =>
      reply.code(status).send({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });

    if (msg.jsonrpc !== '2.0') return rpcError(-32600, 'Invalid Request: jsonrpc must be "2.0"', 400);
    const hasId = typeof msg.id === 'string' || typeof msg.id === 'number';
    // Notifications (e.g. notifications/initialized) and client responses carry nothing to answer.
    if (typeof msg.method !== 'string' || !hasId) {
      if (typeof msg.method !== 'string' && !('result' in msg) && !('error' in msg)) {
        return rpcError(-32600, 'Invalid Request: method is required', 400);
      }
      return reply.code(202).send();
    }

    try {
      let result: unknown;
      switch (msg.method) {
        case 'initialize': {
          const requested = msg.params?.protocolVersion;
          result = {
            protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'woc-panel-mcp', version: deps.panelVersion || 'dev' },
            instructions: scope ? agentInstructions(scope) : runner.instructions,
          };
          break;
        }
        case 'ping':
          result = {};
          break;
        case 'tools/list':
          result = { tools: scope ? runner.tools.filter((t) => scope!.tools.has(t.name)) : runner.tools };
          break;
        case 'tools/call': {
          const name = msg.params?.name;
          if (typeof name !== 'string' || !name) return rpcError(-32602, 'Invalid params: name is required');
          result = await runner.callTool(name, msg.params?.arguments, mediaOrigin(mediaPublicUrl, req), scope ?? undefined);
          break;
        }
        default:
          return rpcError(-32601, `Method not found: ${msg.method}`);
      }
      return reply.code(200).send({ jsonrpc: '2.0', id: msg.id, result });
    } catch (e: any) {
      log(`[mcp] request error: ${e?.message || e}`);
      return rpcError(-32603, 'Internal server error', 500);
    }
  });

  log(
    `[mcp] Streamable HTTP endpoint enabled at POST /mcp (allowWrite=${allowWrite}, allowDbRead=${allowDbRead}` +
      (allowWrite ? `, editorMaxDiffPixels=${editorMaxDiffPixels}` : '') +
      ')',
  );
  return {
    enabled: true,
    allowWrite,
    allowDbRead,
    agentSessions,
    suspendAgentSends: runner.suspend,
    resumeAgentSends: runner.resumeSuspended,
    agentSendSuspension: runner.suspension,
  };
}
