// MCP（Model Context Protocol）端点：POST /mcp，Streamable HTTP 的无状态 JSON 响应模式。
// 让 AI 客户端查看实例状态 / 日志 / 截图；显式打开 MCP_ALLOW_WRITE 后还能在微信实例里点击、滚动、起草并发送消息。
// 没设 MCP_AUTH_TOKEN 时整个端点不注册。协议只用到 initialize / ping / tools/list / tools/call 四个请求，
// 直接按 JSON-RPC 处理，不引入 SDK 依赖（R7）。实例里的操作见 mcp-desktop.ts。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isAllowedHost } from './host-guard.js';
import { instanceAppType, publicInstance, type Instance } from './store.js';
import { msgdbStatus, msgdbQuery, msgdbMediaLocate, type MsgdbResult } from './msgdb.js';
import { signMediaId } from './media-handle.js';
import type { ClipboardTextResult, RuntimeState, TransferFile, WechatStatus } from './docker.js';
import {
  compareSessionFingerprints,
  countHeaderInkPixels,
  DEFAULT_EDITOR_MAX_DIFF_PIXELS,
  DEFAULT_VIDEO_LIST_LIMIT,
  DEFAULT_VIDEO_MAX_WIDTH,
  DisplaySizeMismatchError,
  encodeGrayPng,
  InputCommandError,
  isInSendButtonZone,
  MAX_VIDEO_FRAMES,
  MAX_VIDEO_LIST_LIMIT,
  MAX_VIDEO_MAX_WIDTH,
  MIN_HEADER_INK_PIXELS,
  MIN_VIDEO_MAX_WIDTH,
  VideoInspectError,
  type ClickOptions,
  type EditorCheckMetrics,
  type FingerprintComparison,
  type HeaderCheckMetrics,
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
  type VideoSendMechanism,
  type VideoSendOptions,
  type VideoSendResult,
  type FileKind,
  type FileProbeOptions,
  type FileProbeResult,
  VideoSendError,
  probeFileInInstance,
  sendVideoInInstance,
} from './mcp-desktop.js';
import { DIAG_RANGES, filterSince, rangeToMs } from './logs.js';
import { importVideoFromUrl, MediaImportError, videoNameFromUrl } from './media-import.js';
import { createChatOcr, openChat, type OpenChatDeps, type OpenChatResult } from './open-chat.js';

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

// Validate base64 image arguments shared by woc_draft_image and woc_send_image.
function parseDraftImageArgs(args: Record<string, unknown>): { mimeType: string; imageBuf: Buffer; imageBytes: number } {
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
  return { mimeType, imageBuf, imageBytes: imageBuf.length };
}
const MAX_LOG_TAIL = 500;
const MAX_LOG_BYTES = 64 * 1024; // 64 KiB cap on returned log text
const DEFAULT_SCREENSHOT_MAX_WIDTH = 1280;
const MIN_SCREENSHOT_MAX_WIDTH = 320;
const MAX_SCREENSHOT_MAX_WIDTH = 2560;
const MAX_DRAFT_TEXT_CHARS = 500;
const DEFAULT_DRAFT_TTL_MS = 60_000;
const MAX_DRAFT_ENTRIES = 32;
const DEFAULT_CONFIRM_MAX_SAMPLES = 3;
const DEFAULT_CONFIRM_SAMPLE_DELAY_MS = 350;
const DEFAULT_POST_SEND_SETTLE_MS = 300;
const MAX_EDITOR_MAX_DIFF_PIXELS = 100_000;
const RESIDUAL_DRAFT_META = {
  input_may_have_residual_draft: true,
  discard_hint: 'Call woc_discard_draft to clear any residual text in the WeChat input box.',
} as const;
const DEFAULT_WRITE_WINDOW_MS = 60_000;
const DEFAULT_WRITE_MAX_PER_WINDOW = 20;
const DEFAULT_SEND_WINDOW_MS = 60_000;
const DEFAULT_SEND_MAX_PER_WINDOW = 3;
const DEFAULT_SEND_MIN_INTERVAL_MS = 3_000;
const MAX_VIDEO_SEND_BYTES = 100 * 1024 * 1024;
const VIDEO_TOKEN_TTL_MS = 10 * 60_000;
const MAX_VIDEO_TOKENS = 32; // 100 MiB cap on a video file dispatched from the instance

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
  allowWrite?: boolean;
  allowDbRead?: boolean;
  allowAutoSend?: boolean;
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
  wechatWindowInfo: (inst: Instance) => Promise<WechatWindowInfo>;
  captureInstanceScreenshot: (inst: Instance, opts?: ScreenshotOptions) => Promise<ScreenshotResult>;
  readClipboardImage?: (inst: Instance) => Promise<Buffer>;
  readClipboardText?: (inst: Instance) => Promise<ClipboardTextResult>;
  listWechatVideos?: (inst: Instance, limit?: number) => Promise<WechatVideoItem[]>;
  inspectWechatVideo?: (inst: Instance, opts?: WechatVideoInspectOptions) => Promise<WechatVideoInspectResult>;
  clickInInstance?: (inst: Instance, opts: ClickOptions) => Promise<{ displayWidth: number; displayHeight: number }>;
  scrollInInstance?: (inst: Instance, opts: ScrollOptions) => Promise<{ displayWidth: number; displayHeight: number }>;
  // Focuses the WeChat chat input, clears it and pastes text. Never presses Return.
  pasteDraftInInstance?: (inst: Instance, text: string) => Promise<void>;
  // Focuses the WeChat chat input, clears it and pastes an image. Never presses Return.
  pasteDraftImageInInstance?: (inst: Instance, mime: string, content: Buffer) => Promise<void>;
  clearInputInInstance?: (inst: Instance) => Promise<void>;
  // Presses Return once after checking the WeChat main window is still active. Must NOT take the input lock itself.
  sendReturnInInstance?: (inst: Instance, expectedWindowId: string, opts?: { focusCheck?: boolean }) => Promise<void>;
  sendVideoInInstance?: (inst: Instance, opts: VideoSendOptions) => Promise<VideoSendResult>;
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
  draftTtlMs?: number;
  editorMaxDiffPixels?: number | null;
  confirmMaxSamples?: number;
  confirmSampleDelayMs?: number;
  postSendSettleMs?: number;
  confirmFocusCheck?: boolean;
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

const WRITE_IDEMPOTENT_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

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
      'Locate a media or attachment message (image/video/file) and return metadata plus a signed download URL. Images are returned as thumbnails unless the original was downloaded in the client (variant field says which). Videos are the plaintext mp4; files are returned as-is with mime inferred from the extension. The URL is absolute, works without auth until it expires (24h), and can be GET directly to fetch the bytes. Does not return base64.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: { type: 'string' },
        chat: { type: 'string', description: 'Chat username where the media message lives.' },
        local_id: { type: 'number', description: 'Message local_id (from woc_get_messages or an event).' },
        account: { type: 'string' },
      },
      required: ['instance_id', 'chat', 'local_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

export const MCP_WRITE_TOOLS: Tool[] = [
  {
    name: 'woc_session_header',
    description:
      'WeChat instances only. Read-only companion of the write tools (only listed when they are enabled). Captures the title bar of the chat that is open right now at native resolution and returns it as an image together with header_digest, a stable identifier of that title. Pass header_digest as expected_header_digest to woc_draft_reply so the draft is refused if a different chat is open by then. Chats with pixel-identical titles share a digest.',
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
    name: 'woc_open_chat',
    description: 'Start opening a WeChat chat by exact database username. Requires write and database access and configured OCR. Returns a job_id to poll with woc_open_chat_status. Opens only a unique visible match, may mark it read, never sends.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' }, username: { type: 'string' } },
      required: ['instance_id', 'username'], additionalProperties: false },
    annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: 'woc_open_chat_status',
    description: 'Check an open-chat job. Only a successful job returns a fresh header_digest. No message has been sent.',
    inputSchema: { type: 'object', properties: { instance_id: { type: 'string' }, job_id: { type: 'string' } },
      required: ['instance_id', 'job_id'], additionalProperties: false },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'woc_click',
    description:
      'Click at native X11 display coordinates (NOT scaled screenshot coordinates) inside a running WOC instance. Rejects if live display dimensions do not match display_width/display_height, if a human is viewing/controlling VNC, or if stopped. Clicking WeChat bottom-right Send button to bypass woc_draft_reply + woc_confirm_send is prohibited and blocked (send_button_click_blocked). Invalidates any pending drafts for this instance before the click is dispatched, including when the click then fails or times out.',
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
      'Scroll at native X11 display coordinates inside a running WOC instance. Rejects if live display dimensions do not match display_width/display_height, if a human is viewing/controlling VNC, or if stopped. Invalidates any pending drafts for this instance before the scroll is dispatched, including when it then fails or times out.',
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
    name: 'woc_draft_reply',
    description:
      'WeChat instances only. Clear any residual text in the active WeChat chat editor and paste draft reply text (NEVER presses Return). Before pasting it checks that the chat header is not blank and, when expected_header_digest is given, that the open chat is still that one; otherwise nothing is pasted. Returns a post-paste screenshot, native-resolution crops of the header and of the input box, and a short-lived single-use draft_id for woc_confirm_send. Issuing a draft invalidates every older draft_id of the instance.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'Instance ID (from woc_list_instances).',
        },
        text: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_DRAFT_TEXT_CHARS,
          description: `Draft message text to paste into WeChat editor (1..${MAX_DRAFT_TEXT_CHARS} chars; clears existing input first, never sent automatically).`,
        },
        expected_header_digest: {
          type: 'string',
          pattern: '^[0-9a-f]{32}$',
          description:
            'header_digest from woc_session_header for the chat this reply is meant for. If another chat is open, the call fails with session_header_mismatch and nothing is pasted. Strongly recommended: the chat list reorders whenever a message arrives.',
        },
        max_width: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_SCREENSHOT_MAX_WIDTH,
          description: `Target max width for the post-paste verification screenshot (default ${DEFAULT_SCREENSHOT_MAX_WIDTH}; 0 for native; or ${MIN_SCREENSHOT_MAX_WIDTH}-${MAX_SCREENSHOT_MAX_WIDTH}).`,
        },
        full_resolution: {
          type: 'boolean',
          description: 'Capture post-paste verification screenshot at full native width.',
        },
      },
      required: ['instance_id', 'text'],
      additionalProperties: false,
    },
    annotations: WRITE_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: 'woc_draft_image',
    description:
      'WeChat instances only. Clear any residual draft in the active WeChat chat editor and paste an image (PNG/JPEG/GIF/WebP/BMP, <= 4 MiB, NEVER presses Return). Before pasting it checks that the chat header is not blank and, when expected_header_digest is given, that the open chat is still that one; otherwise nothing is pasted. Returns a post-paste screenshot, native-resolution crops of the header and of the input box, and a short-lived single-use draft_id for woc_confirm_send. Issuing a draft invalidates every older draft_id of the instance.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'Instance ID (from woc_list_instances).',
        },
        image_base64: {
          type: 'string',
          minLength: 1,
          description: 'Base64-encoded image bytes (decoded size <= 4 MiB; never sent automatically).',
        },
        mime_type: {
          type: 'string',
          enum: [...ALLOWED_IMAGE_MIMES],
          description: 'Image MIME type matching the binary signature of image_base64.',
        },
        expected_header_digest: {
          type: 'string',
          pattern: '^[0-9a-f]{32}$',
          description:
            'header_digest from woc_session_header for the chat this image is meant for. If another chat is open, the call fails with session_header_mismatch and nothing is pasted.',
        },
        max_width: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_SCREENSHOT_MAX_WIDTH,
          description: `Target max width for the post-paste verification screenshot (default ${DEFAULT_SCREENSHOT_MAX_WIDTH}; 0 for native; or ${MIN_SCREENSHOT_MAX_WIDTH}-${MAX_SCREENSHOT_MAX_WIDTH}).`,
        },
        full_resolution: {
          type: 'boolean',
          description: 'Capture post-paste verification screenshot at full native width.',
        },
      },
      required: ['instance_id', 'image_base64', 'mime_type'],
      additionalProperties: false,
    },
    annotations: WRITE_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: 'woc_confirm_send',
    description:
      'WeChat instances only. Consume a single-use draft_id from woc_draft_reply, re-verify runtime/human-control/window geometry/header+editor fingerprints (pixel-exact) and that the WeChat main window is still the active window, press Return once, then check that the draft left the input box. Returns send_verified=true only when that last check passed; send_unconfirmed means Return was pressed but the draft is still in the box. Never retries on error and never re-pastes.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'Instance ID matching the draft.',
        },
        draft_id: {
          type: 'string',
          description: 'Single-use draft_id returned by woc_draft_reply.',
        },
      },
      required: ['instance_id', 'draft_id'],
      additionalProperties: false,
    },
    annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: 'woc_discard_draft',
    description:
      'WeChat instances only. Invalidate all pending unconsumed draft_ids for an instance and clear any residual text in the active WeChat chat input box (ctrl+a + BackSpace, never presses Return).',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'Instance ID whose pending drafts and chat input box should be cleared.',
        },
      },
      required: ['instance_id'],
      additionalProperties: false,
    },
    annotations: WRITE_IDEMPOTENT_ANNOTATIONS,
  },
  {
    name: 'woc_send_message',
    description:
      'WeChat instances only. Auto-send mode (requires MCP_ALLOW_WRITE=1 AND MCP_ALLOW_AUTO_SEND=1; not listed otherwise). Pins the open chat to expected_header_digest, pastes text and presses Return once in a single call, with NO human review step. It still refuses when a human is viewing/controlling the instance, when the header digest does not match, when the chat/editor changes between paste and Return, and when the send rate limit is hit. Returns send_verified=true only when the draft left the input box; never retries and never re-pastes.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'WeChat instance ID (from woc_list_instances).',
        },
        text: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_DRAFT_TEXT_CHARS,
          description: `Message text to send (1-${MAX_DRAFT_TEXT_CHARS} chars, plain text only).`,
        },
        expected_header_digest: {
          type: 'string',
          pattern: '^[0-9a-f]{32}$',
          description:
            'Required. header_digest from woc_session_header for the chat this message is meant for. If another chat is open, the call fails with session_header_mismatch and nothing is pasted.',
        },
      },
      required: ['instance_id', 'text', 'expected_header_digest'],
      additionalProperties: false,
    },
    annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: 'woc_send_image',
    description:
      'WeChat instances only. Auto-send image variant (requires MCP_ALLOW_WRITE=1 AND MCP_ALLOW_AUTO_SEND=1; not listed otherwise). Pins the open chat to expected_header_digest, pastes one image (png/jpeg/gif/webp/bmp, <= 4 MiB decoded) and presses Return once in a single call, with NO human review step. Same refusal rules as woc_send_message: human_in_control, header mismatch, chat/editor changes after paste, send rate limit. Returns send_verified=true only when the draft left the input box; never retries.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'WeChat instance ID (from woc_list_instances).',
        },
        image_base64: {
          type: 'string',
          description: `Base64 image payload (decoded size 1..${MAX_DRAFT_IMAGE_BYTES} bytes).`,
        },
        mime_type: {
          type: 'string',
          enum: [...ALLOWED_IMAGE_MIMES],
          description: 'Image MIME type; the bytes must match this signature.',
        },
        expected_header_digest: {
          type: 'string',
          pattern: '^[0-9a-f]{32}$',
          description:
            'Required. header_digest from woc_session_header for the chat this image is meant for. If another chat is open, the call fails with session_header_mismatch and nothing is pasted.',
        },
      },
      required: ['instance_id', 'image_base64', 'mime_type', 'expected_header_digest'],
      additionalProperties: false,
    },
    annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: 'woc_send_video',
    description:
      'WeChat instances only. EXPERIMENTAL auto-send video (requires MCP_ALLOW_WRITE=1 AND MCP_ALLOW_AUTO_SEND=1; not listed otherwise). Pins expected_header_digest, then dispatches one video file that ALREADY exists inside the instance (path under /config/Desktop or /config/.woc-mcp, <= 100 MiB) using the selected mechanism. mechanism="drag" uses the built-in GTK3 drag source + xdotool, then presses Return once (WeChat stages the dropped video in the composer first) and is intended to produce a playable video message; "dialog" drives the attachment file dialog (usually a FILE CARD, useful for calibration); "clipboard" pastes a file URI (experimental). None of the three can prove WeChat accepted or uploaded the file: a successful call returns dispatched=true and a post-action screenshot, never sent=true. No retry.',
    inputSchema: {
      type: 'object',
      properties: {
        instance_id: {
          type: 'string',
          description: 'WeChat instance ID (from woc_list_instances).',
        },
        path: {
          type: 'string',
          description: 'Absolute path inside the instance. Must resolve under one of MCP_VIDEO_PATH_ROOTS (default /config/Desktop and /config/.woc-mcp); symlinks escaping those roots are rejected. Provide either path or video_token.',
        },
        file_token: {
          type: 'string',
          description: 'Token returned by woc_prepare_file (single use, 10 min). Provide either path or file_token.',
        },
        video_token: {
          type: 'string',
          description: 'Deprecated alias of file_token.',
        },
        expected_header_digest: {
          type: 'string',
          pattern: '^[0-9a-f]{32}$',
          description: 'Required. header_digest from woc_session_header for the chat this video is meant for.',
        },
        mechanism: {
          type: 'string',
          enum: ['drag', 'dialog', 'clipboard'],
          default: 'drag',
          description: 'Dispatch mechanism. drag = playable video message attempt (built-in GTK3 drag source); dialog = attachment file dialog (usually file card); clipboard = file-URI paste (experimental).',
        },
        drop_x: {
          type: 'integer',
          description: 'Optional drop target X in native display pixels (default: 55% of the WeChat window width).',
        },
        drop_y: {
          type: 'integer',
          description: 'Optional drop target Y in native display pixels (default: 45% of the WeChat window height).',
        },
        attach_x: {
          type: 'integer',
          description: 'Optional attachment-button X in native display pixels (dialog mechanism only; default derives from the window layout).',
        },
        attach_y: {
          type: 'integer',
          description: 'Optional attachment-button Y in native display pixels (dialog mechanism only).',
        },
      },
      required: ['instance_id', 'expected_header_digest'],
      additionalProperties: false,
    },
    annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: 'woc_prepare_file',
    description:
      'Stage a file (video or other) for woc_send_video. Provide exactly one source: url (http/https, downloaded by the panel with SSRF guards, <= 100 MiB) or path (already inside the instance under MCP_VIDEO_PATH_ROOTS). Videos get extension/size/container/video-stream checks with ffprobe; other files only size/path checks. Returns a single-use video_token (10 min) plus bash-visible metadata. Does not touch the GUI. Requires MCP_ALLOW_WRITE=1.',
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

// ---------- Bounded In-Memory Draft Store (NEVER stores message plaintext) ----------
interface DraftEntry {
  draftId: string;
  instanceId: string;
  createdAt: number;
  expiresAt: number;
  textLength: number;
  fingerprint: SessionFingerprint;
}

class DraftStore {
  private readonly entries = new Map<string, DraftEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(opts: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_DRAFT_TTL_MS;
    this.maxEntries = opts.maxEntries ?? MAX_DRAFT_ENTRIES;
    this.now = opts.now ?? (() => Date.now());
  }

  private prune(ts: number): void {
    for (const [id, entry] of this.entries) {
      if (ts > entry.expiresAt) this.entries.delete(id);
    }
  }

  create(instanceId: string, textLength: number, fingerprint: SessionFingerprint): DraftEntry {
    const ts = this.now();
    this.prune(ts);
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    const draftId = randomBytes(16).toString('hex');
    const entry: DraftEntry = {
      draftId,
      instanceId,
      createdAt: ts,
      expiresAt: ts + this.ttlMs,
      textLength,
      fingerprint,
    };
    this.entries.set(draftId, entry);
    return entry;
  }

  // Atomically look up and delete so draft_id can NEVER be reused even on mismatch/failure.
  consume(draftId: string): DraftEntry | null {
    const entry = this.entries.get(draftId) ?? null;
    if (entry) this.entries.delete(draftId);
    return entry;
  }

  // Invalidate all unconsumed drafts for a specific instance (called before a click/scroll/discard is dispatched and before a new draft is pasted).
  invalidateInstance(instanceId: string): number {
    let count = 0;
    for (const [id, entry] of this.entries) {
      if (entry.instanceId === instanceId) {
        this.entries.delete(id);
        count++;
      }
    }
    return count;
  }
}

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
    this.entries.delete(token);
    if (this.now() > entry.expiresAt) return { error: 'file_token_expired' };
    if (entry.instanceId !== instanceId) return { error: 'file_token_instance_mismatch' };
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

  checkAndRecord(isConfirmSend: boolean): { allowed: true } | { allowed: false; retryAfterMs: number; scope: 'write' | 'confirm_send' } {
    const ts = this.now();
    this.prune(this.writeHits, this.writeWindowMs, ts);
    this.prune(this.sendHits, this.sendWindowMs, ts);

    if (isConfirmSend) {
      if (this.sendHits.length > 0) {
        const elapsed = ts - this.sendHits[this.sendHits.length - 1];
        if (elapsed < this.sendMinIntervalMs) {
          return {
            allowed: false,
            retryAfterMs: Math.max(1, this.sendMinIntervalMs - elapsed),
            scope: 'confirm_send',
          };
        }
      }
      if (this.sendHits.length >= this.sendMax) {
        return {
          allowed: false,
          retryAfterMs: Math.max(1, this.sendHits[0] + this.sendWindowMs - ts),
          scope: 'confirm_send',
        };
      }
    }

    if (this.writeHits.length >= this.writeMax) {
      return {
        allowed: false,
        retryAfterMs: Math.max(1, this.writeHits[0] + this.writeWindowMs - ts),
        scope: 'write',
      };
    }

    this.writeHits.push(ts);
    if (isConfirmSend) this.sendHits.push(ts);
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

function parseScreenshotArgs(args: Record<string, unknown>, allowCrop = true): ScreenshotOptions {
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
  if (allowCrop && args.crop !== undefined) {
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
  allowAutoSend: boolean;
  videoPathRoots: string[];
  videoStore: VideoTokenStore;
  editorMaxDiffPixels: number | null;
  confirmFocusCheck: boolean;
  draftStore: DraftStore;
  rateLimiter: WriteRateLimiter;
  dbRate: Map<string, number[]>;
  now: () => number;
}

const DB_TOOL_NAMES = new Set(MCP_DB_TOOLS.map((t) => t.name));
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

function createToolRunner(deps: McpDeps, state: McpRuntimeState) {
  const log = deps.log ?? ((line: string) => console.log(line));
  const ocrUrl = process.env.MCP_CHAT_OCR_URL?.trim();
  let openChatDeps = deps.openChatDeps;
  if (!openChatDeps && state.allowWrite && state.allowDbRead && ocrUrl && deps.captureSessionFingerprint && deps.withInputLock) {
    try {
      openChatDeps = { ocr: createChatOcr(ocrUrl), capture: deps.captureSessionFingerprint };
    } catch {
      log('[mcp] woc_open_chat disabled: invalid MCP_CHAT_OCR_URL');
    }
  }
  const canOpenChat = state.allowWrite && state.allowDbRead && !!openChatDeps && !!deps.withInputLock;
  type OpenChatJob = { instanceId: string; endedAt?: number; result?: OpenChatResult };
  const openChatJobs = new Map<string, OpenChatJob>();
  const openChatBusy = new Set<string>();
  const writeTools = state.allowWrite
    ? MCP_WRITE_TOOLS.filter((t) => (state.allowAutoSend || (t.name !== 'woc_send_message' && t.name !== 'woc_send_image' && t.name !== 'woc_send_video')) &&
        (canOpenChat || (t.name !== 'woc_open_chat' && t.name !== 'woc_open_chat_status')))
    : [];
  const dbTools = state.allowDbRead ? MCP_DB_TOOLS : [];
  const activeTools = [...MCP_TOOLS, ...dbTools, ...writeTools];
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
  const unsupportedApp = (tool: string, inst: Instance, t0: number, isWrite: boolean, textLength?: number): ToolResult | null => {
    const appType = instanceAppType(inst);
    if (appType === 'wechat') return null;
    if (isWrite) {
      auditWrite({
        tool,
        instance_id: inst.id,
        ...(textLength !== undefined ? { text_length: textLength } : {}),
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

  const withLock = <T>(inst: Instance, op: () => Promise<T>): Promise<T> =>
    deps.withInputLock ? deps.withInputLock(inst, op) : op();
  const isInputBusy = (e: any): boolean => e?.statusCode === 409;
  const inputBusyPayload = (id: string) => ({
    ok: false,
    error: 'input_busy',
    instance_id: id,
    dispatched: 'no',
    message: 'Another input operation is in progress on this instance; nothing was dispatched. Retry shortly.',
  });

  // Maps the known failure modes of click / scroll / clear to structured results; returns null for anything else.
  const inputFailureResult = (tool: string, id: string, e: any, invalidatedDrafts: number, t0: number) => {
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
        invalidated_drafts: invalidatedDrafts,
      });
    }
    if (isInputBusy(e)) {
      auditWrite({ tool, instance_id: id, result: 'rejected', error: 'input_busy', duration_ms: state.now() - t0 });
      return jsonTextResult({ ...inputBusyPayload(id), invalidated_drafts: invalidatedDrafts });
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
          invalidated_drafts: invalidatedDrafts,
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

  const formatHeaderCheck = (m: HeaderCheckMetrics) => ({
    match: m.match,
    diff_pixels: m.diffPixels,
    total_pixels: m.totalPixels,
    mean_abs_diff: m.meanAbsDiff,
  });
  const formatEditorCheck = (m: EditorCheckMetrics) => ({
    enforced: m.enforced,
    match: m.match,
    diff_pixels: m.diffPixels,
    changed_pixels_20: m.changedPixels20,
    total_pixels: m.totalPixels,
    mean_abs_diff: m.meanAbsDiff,
    changed_pixel_ratio: m.changedPixelRatio,
    max_diff_pixels: m.maxDiffPixels,
  });

  // Shared pre-execution guardrail for all write tools.
  const checkWriteGuards = async (
    inst: Instance,
    isConfirmSend: boolean,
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

    const rate = state.rateLimiter.checkAndRecord(isConfirmSend);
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

  // Re-verify a pinned session, press Return exactly once, then check the draft left the input box.
  // Caller MUST hold the instance input lock; never re-pastes and never retries.
  const sendPinnedDraftUnderLock = async (
    inst: Instance,
    fingerprint: SessionFingerprint,
    textLength: number,
    auditResult: (result: 'ok' | 'rejected' | 'error', error?: string) => void,
  ): Promise<ToolResult> => {
    if (!deps.captureSessionFingerprint || !deps.sendReturnInInstance) {
      throw new Error('send handlers not configured');
    }
    const capture = deps.captureSessionFingerprint;
    const sendReturn = deps.sendReturnInInstance;
    const maxSamples = Math.max(1, deps.confirmMaxSamples ?? DEFAULT_CONFIRM_MAX_SAMPLES);
    const sampleDelayMs = Math.max(0, deps.confirmSampleDelayMs ?? DEFAULT_CONFIRM_SAMPLE_DELAY_MS);
    const settleMs = Math.max(0, deps.postSendSettleMs ?? DEFAULT_POST_SEND_SETTLE_MS);
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const editorMaxDiff = state.editorMaxDiffPixels;
    const residualMeta = RESIDUAL_DRAFT_META;

    let samplesTaken = 0;
    let finalCmp: FingerprintComparison | null = null;
    let bestCmp: FingerprintComparison | null = null;

    for (let attempt = 1; attempt <= maxSamples; attempt++) {
      if (attempt > 1 && sampleDelayMs > 0) {
        await sleep(sampleDelayMs);
      }
      const liveFp = await capture(inst);
      const attemptCmp = compareSessionFingerprints(fingerprint, liveFp, {
        editorMaxDiffPixels: editorMaxDiff,
      });
      samplesTaken = attempt;

      // Geometry or header mismatch aborts immediately on ANY sample (zero tolerance).
      if (
        attemptCmp.reason === 'window_geometry_mismatch' ||
        attemptCmp.reason === 'session_fingerprint_mismatch'
      ) {
        finalCmp = attemptCmp;
        break;
      }

      if (!bestCmp || attemptCmp.editorCheck.diffPixels < bestCmp.editorCheck.diffPixels) {
        bestCmp = attemptCmp;
      }

      // Early exit as soon as header matches (0px) and editor diff is within threshold.
      if (attemptCmp.match) {
        finalCmp = attemptCmp;
        break;
      }
    }

    const cmp = finalCmp ?? bestCmp!;
    if (!cmp.match) {
      const errCode = cmp.reason ?? 'session_fingerprint_mismatch';
      auditResult('rejected', errCode);
      return jsonTextResult({
        ok: false,
        error: errCode,
        instance_id: inst.id,
        detail: cmp.detail,
        samples_taken: samplesTaken,
        header_check: formatHeaderCheck(cmp.headerCheck),
        editor_check: formatEditorCheck(cmp.editorCheck),
        ...residualMeta,
        message: 'Active chat window, header, or editor changed since the message was pinned; send aborted.',
      });
    }

    // Sampling takes up to ~1.3s: re-check right before the key press that a human did not arrive meanwhile.
    const human = humanInControl(inst);
    if (human) {
      auditResult('rejected', 'human_in_control');
      return jsonTextResult({ ...human, sent: false, ...residualMeta });
    }

    // Send ONE Return key — NEVER re-paste and NEVER auto-retry on failure.
    try {
      await sendReturn(inst, fingerprint.wechatWindow.id, { focusCheck: state.confirmFocusCheck });
    } catch (e: any) {
      if (e instanceof InputCommandError && e.dispatched === 'no') {
        auditResult('rejected', e.code);
        return jsonTextResult({
          ok: false,
          error: e.code,
          instance_id: inst.id,
          sent: false,
          detail: e.message,
          ...residualMeta,
          message:
            'Return was NOT pressed (for focus_mismatch: the WeChat main window is no longer the active window, e.g. a dialog took focus).',
        });
      }
      const msg = e instanceof Error ? e.message : String(e);
      auditResult('error', 'send_uncertain_no_retry');
      return jsonTextResult(
        {
          ok: false,
          error: 'send_uncertain_no_retry',
          instance_id: inst.id,
          detail: msg,
          ...residualMeta,
          message: 'Return key dispatch failed or timed out; the message was NOT auto-retried. Inspect a screenshot before retrying manually.',
        },
        true,
      );
    }

    // Post-send check: the message left the input box only if the editor no longer matches the draft in ANY frame.
    let postSend: 'verified' | 'editor_unchanged' | 'inconclusive' = 'inconclusive';
    let postSendDetail: string | undefined;
    let postSamples = 0;
    try {
      if (settleMs > 0) await sleep(settleMs);
      let everyFrameDiffers = true;
      for (let attempt = 1; attempt <= maxSamples; attempt++) {
        if (attempt > 1 && sampleDelayMs > 0) await sleep(sampleDelayMs);
        const afterFp = await capture(inst);
        postSamples = attempt;
        const afterCmp = compareSessionFingerprints(fingerprint, afterFp, {
          editorMaxDiffPixels: editorMaxDiff ?? 0,
        });
        if (afterCmp.reason === 'window_geometry_mismatch' || afterCmp.reason === 'session_fingerprint_mismatch') {
          everyFrameDiffers = false;
          postSendDetail = 'chat header or window changed right after Return';
          break;
        }
        if (afterCmp.match) {
          everyFrameDiffers = false;
          postSend = 'editor_unchanged';
          break;
        }
      }
      if (everyFrameDiffers) postSend = 'verified';
    } catch (e: any) {
      postSend = 'inconclusive';
      postSendDetail = `post-send capture failed: ${e instanceof Error ? e.message : String(e)}`;
    }

    const sendChecks = {
      samples_taken: samplesTaken,
      header_check: formatHeaderCheck(cmp.headerCheck),
      editor_check: formatEditorCheck(cmp.editorCheck),
      post_send: { result: postSend, samples_taken: postSamples, ...(postSendDetail ? { detail: postSendDetail } : {}) },
    };
    if (postSend === 'editor_unchanged') {
      auditResult('error', 'send_unconfirmed');
      return jsonTextResult({
        ok: false,
        error: 'send_unconfirmed',
        instance_id: inst.id,
        return_dispatched: true,
        text_length: textLength,
        ...sendChecks,
        ...residualMeta,
        message:
          'Return was pressed once but the input box still shows the draft, so the message was probably NOT sent (e.g. WeChat is set to send with Ctrl+Enter). Not retried; inspect a screenshot.',
      });
    }

    auditResult('ok');
    return jsonTextResult({
      ok: true,
      sent: true,
      send_verified: postSend === 'verified',
      instance_id: inst.id,
      text_length: textLength,
      ...sendChecks,
    });
  };

  const instructions = state.allowWrite
    ? 'MCP server for WechatOnCloud (WOC) with controlled write tools enabled. Never assumes stopped instances can be started. Always inspect screenshot/window info before clicking; the chat list reorders whenever a message arrives, so never reuse old coordinates without a fresh screenshot. Before drafting text or images, call woc_session_header, confirm from its image that the intended chat is open, and pass its header_digest to woc_draft_reply or woc_draft_image as expected_header_digest. Always review the drafted images and obtain explicit user approval before calling woc_confirm_send.' +
      (state.allowAutoSend
        ? ' woc_send_message and woc_send_image are AUTO-SEND: they paste and press Return in one call without a review step, so only use them when the user explicitly asked for unattended sending and the content is already settled.'
        : '')
    : 'Read-only MCP server for WechatOnCloud (WOC). Never assumes stopped instances can be started; check runtime state first.';

  const callTool = async (toolName: string, rawArgs: unknown, origin?: string): Promise<ToolResult> => {
    const args: Record<string, unknown> =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
    const t0 = state.now();
    let logInstanceId = '-';
    const isWriteTool =
      toolName === 'woc_open_chat' ||
      toolName === 'woc_click' ||
      toolName === 'woc_scroll' ||
      toolName === 'woc_draft_reply' ||
      toolName === 'woc_draft_image' ||
      toolName === 'woc_confirm_send' ||
      toolName === 'woc_discard_draft' ||
      toolName === 'woc_send_message' ||
      toolName === 'woc_send_image' ||
      toolName === 'woc_send_video' ||
      toolName === 'woc_prepare_file';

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
      if (!chat || !localId) {
        return jsonTextResult({ ok: false, error: 'invalid_argument', message: 'chat and local_id are required' }, true);
      }
      if (!dbRate(id, chat)) {
        log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=rate_limited`);
        return jsonTextResult({ ok: false, error: 'rate_limited', instance_id: id }, true);
      }
      const meta = await msgdbMediaLocate(inst, chat, localId);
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
      const result = {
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
      log(`[mcp] tool=${toolName} instanceId=${id} chat_hash=${createHash('sha256').update(chat).digest('hex').slice(0, 12)} durationMs=${state.now() - t0} ok=true`);
      return jsonTextResult(result, false);
    }

    // Strict feature gate: when MCP_ALLOW_WRITE !== '1', write tools (and their read-only companion) behave as unknown tools.
    if ((isWriteTool || toolName === 'woc_session_header') && !state.allowWrite) {
      log(`[mcp] tool=${toolName} instanceId=- durationMs=${state.now() - t0} ok=false reason=unknown_tool`);
      return jsonTextResult({ ok: false, error: 'unknown_tool', tool: toolName }, true);
    }

    // 读侧总开关同理：关闭时这些工具不注册，调用方看到的是 unknown_tool。
    if (DB_TOOL_NAMES.has(toolName) && !state.allowDbRead) {
      log(`[mcp] tool=${toolName} instanceId=- durationMs=${state.now() - t0} ok=false reason=unknown_tool`);
      return jsonTextResult({ ok: false, error: 'unknown_tool', tool: toolName }, true);
    }

    // Auto-send is a separate switch on top of MCP_ALLOW_WRITE: without it the tool does not exist.
    if ((toolName === 'woc_send_message' || toolName === 'woc_send_image' || toolName === 'woc_send_video') && !state.allowAutoSend) {
      log(`[mcp] tool=${toolName} instanceId=- durationMs=${state.now() - t0} ok=false reason=unknown_tool`);
      return jsonTextResult({ ok: false, error: 'unknown_tool', tool: toolName }, true);
    }

    if ((toolName === 'woc_open_chat' || toolName === 'woc_open_chat_status') && !canOpenChat) {
      return jsonTextResult({ ok: false, error: 'unknown_tool', tool: toolName }, true);
    }

    try {
      switch (toolName) {
        case 'woc_open_chat_status': {
          const id = requireInstanceId(args);
          if (!dbInstanceAllowed(id)) return jsonTextResult({ ok: false, error: 'instance_forbidden' }, true);
          const job = typeof args.job_id === 'string' ? openChatJobs.get(args.job_id) : undefined;
          if (!job || job.instanceId !== id || (job.endedAt !== undefined && state.now() - job.endedAt >= 300_000)) {
            return jsonTextResult({ ok: false, error: 'job_not_found' }, true);
          }
          if (!job.result) return jsonTextResult({ ok: true, state: 'running' });
          return jsonTextResult({ state: job.result.ok ? 'opened' : 'failed', ...job.result });
        }
        case 'woc_open_chat': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const username = args.username;
          if (typeof username !== 'string' || !/^[^\s\u0000-\u001f\u007f]{1,256}$/u.test(username)) throw new Error('invalid_argument: invalid username');
          if (!dbInstanceAllowed(id)) return jsonTextResult({ ok: false, error: 'instance_forbidden' }, true);
          const inst = deps.findInstance(id);
          if (!inst) return jsonTextResult({ ok: false, error: 'instance_not_found' }, true);
          const unsupported = unsupportedApp(toolName, inst, t0, true);
          if (unsupported) return unsupported;
          const guard = await checkWriteGuards(inst, false);
          if (!guard.ok) return jsonTextResult(guard.payload);
          for (const [key, job] of openChatJobs) {
            if (job.endedAt !== undefined && state.now() - job.endedAt >= 300_000) openChatJobs.delete(key);
          }
          if (openChatBusy.has(id)) return jsonTextResult(inputBusyPayload(id));
          if (openChatJobs.size >= 64 || openChatBusy.size >= 2) return jsonTextResult({ ok: false, error: 'open_chat_busy' });
          const jobId = randomBytes(16).toString('hex');
          const job: OpenChatJob = { instanceId: id };
          openChatJobs.set(jobId, job);
          openChatBusy.add(id);
          void withLock(inst, async () => {
            state.draftStore.invalidateInstance(id);
            return openChat(inst, username, openChatDeps!, () => humanInControl(inst) !== null);
          }).then(
            (result) => { job.result = result; },
            (error) => { job.result = { ok: false, error: isInputBusy(error) ? 'input_busy' : 'open_chat_failed', click_attempted: false }; },
          ).finally(() => {
            job.endedAt = state.now();
            openChatBusy.delete(id);
            const result = job.result!;
            auditWrite({ tool: toolName, instance_id: id, result: result.ok ? 'ok' : 'rejected',
              error: result.ok ? undefined : result.error, duration_ms: job.endedAt - t0 });
          });
          return jsonTextResult({ ok: true, state: 'running', job_id: jobId });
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

        case 'woc_session_header': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const inst = deps.findInstance(id);
          if (!inst) {
            log(`[mcp] tool=${toolName} instanceId=${id} durationMs=${state.now() - t0} ok=false reason=not_found`);
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const unsupportedHeader = unsupportedApp(toolName, inst, t0, false);
          if (unsupportedHeader) return unsupportedHeader;
          const runtime = await deps.instanceRuntime(inst);
          if (runtime !== 'running') {
            log(`[mcp] tool=${toolName} instanceId=${id} runtime=${runtime} durationMs=${state.now() - t0} ok=false reason=instance_stopped`);
            return jsonTextResult({
              ok: false,
              error: 'instance_stopped',
              instance_id: inst.id,
              runtime,
              message: 'Instance is not running; cannot capture the chat header without starting the container.',
            });
          }
          if (!deps.captureSessionFingerprint) throw new Error('captureSessionFingerprint handler not configured');
          const fp = await deps.captureSessionFingerprint(inst);
          const png = encodeGrayPng(fp.headerGray, fp.headerRegion.width, fp.headerRegion.height);
          // Privacy: log metadata ONLY — never the header image or its digest.
          log(`[mcp] tool=${toolName} instanceId=${id} headerInk=${fp.headerInkPixels} bytes=${png.length} durationMs=${state.now() - t0} ok=true`);
          return {
            content: [
              { type: 'image' as const, data: png.toString('base64'), mimeType: 'image/png' },
              {
                type: 'text' as const,
                text: JSON.stringify({
                  ok: true,
                  instance_id: inst.id,
                  header_digest: fp.headerDigest,
                  header_ink_pixels: fp.headerInkPixels,
                  header_blank: fp.headerInkPixels < MIN_HEADER_INK_PIXELS,
                  header_region: fp.headerRegion,
                  display_width: fp.displayWidth,
                  display_height: fp.displayHeight,
                  wechat_window: fp.wechatWindow,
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

          const guard = await checkWriteGuards(inst, false);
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
              message:
                'Clicking inside WeChat bottom-right Send button zone is blocked by woc_click; use woc_draft_reply followed by woc_confirm_send.',
            });
          }

          if (!deps.clickInInstance) throw new Error('clickInInstance handler not configured');
          // Invalidate BEFORE dispatching: a click whose outcome is unknown must never leave a draft confirmable.
          const invalidatedDrafts = state.draftStore.invalidateInstance(inst.id);
          try {
            const click = deps.clickInInstance;
            const actual = await withLock(inst, () =>
              click(inst, { x, y, displayWidth, displayHeight, button, doubleClick }),
            );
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
              invalidated_drafts: invalidatedDrafts,
            });
          } catch (e: any) {
            const failed = inputFailureResult(toolName, id, e, invalidatedDrafts, t0);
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

          const guard = await checkWriteGuards(inst, false);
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

          if (!deps.scrollInInstance) throw new Error('scrollInInstance handler not configured');
          const invalidatedDrafts = state.draftStore.invalidateInstance(inst.id);
          try {
            const scroll = deps.scrollInInstance;
            const actual = await withLock(inst, () =>
              scroll(inst, { x, y, displayWidth, displayHeight, direction, clicks }),
            );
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
              invalidated_drafts: invalidatedDrafts,
            });
          } catch (e: any) {
            const failed = inputFailureResult(toolName, id, e, invalidatedDrafts, t0);
            if (failed) return failed;
            throw e;
          }
        }

        case 'woc_draft_reply': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const text = args.text;
          if (typeof text !== 'string' || text.length === 0 || text.length > MAX_DRAFT_TEXT_CHARS) {
            throw new Error(`invalid_argument: text must be a non-empty string (<= ${MAX_DRAFT_TEXT_CHARS} chars)`);
          }
          const textLength = text.length;
          let expectedDigest: string | undefined;
          if (args.expected_header_digest !== undefined) {
            if (typeof args.expected_header_digest !== 'string' || !/^[0-9a-f]{32}$/.test(args.expected_header_digest)) {
              throw new Error('invalid_argument: expected_header_digest must be the 32-hex header_digest returned by woc_session_header');
            }
            expectedDigest = args.expected_header_digest;
          }
          const shotOpts = parseScreenshotArgs(args, false);

          const inst = deps.findInstance(id);
          if (!inst) {
            auditWrite({ tool: toolName, instance_id: id, text_length: textLength, result: 'rejected', error: 'instance_not_found', duration_ms: state.now() - t0 });
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const unsupportedDraft = unsupportedApp(toolName, inst, t0, true, textLength);
          if (unsupportedDraft) return unsupportedDraft;

          const guard = await checkWriteGuards(inst, false);
          if (!guard.ok) {
            auditWrite({ tool: toolName, instance_id: id, text_length: textLength, result: 'rejected', error: guard.error, duration_ms: state.now() - t0 });
            return jsonTextResult(guard.payload);
          }

          if (!deps.pasteDraftInInstance || !deps.captureSessionFingerprint) {
            throw new Error('draft reply handlers not configured');
          }
          const capture = deps.captureSessionFingerprint;
          const pasteDraft = deps.pasteDraftInInstance;
          const rejectDraft = (error: string) =>
            auditWrite({ tool: toolName, instance_id: id, text_length: textLength, result: 'rejected', error, duration_ms: state.now() - t0 });

          let pasteAttempted = false;
          let outcome:
            | { kind: 'header_blank'; fp: SessionFingerprint }
            | { kind: 'header_mismatch'; fp: SessionFingerprint }
            | { kind: 'session_changed'; cmp: FingerprintComparison }
            | { kind: 'ok'; fp: SessionFingerprint; shot: ScreenshotResult; invalidated: number };
          try {
            // Check, paste and re-check under ONE input lock so no other panel-driven input can slip in between.
            outcome = await withLock(inst, async () => {
              // Validate the open chat BEFORE touching its input box.
              const pre = await capture(inst);
              if (pre.headerInkPixels < MIN_HEADER_INK_PIXELS) return { kind: 'header_blank' as const, fp: pre };
              if (expectedDigest && pre.headerDigest !== expectedDigest) return { kind: 'header_mismatch' as const, fp: pre };

              // Pasting overwrites the input box, so any older draft_id for this instance is stale from here on.
              const invalidated = state.draftStore.invalidateInstance(inst.id);
              pasteAttempted = true;
              // Focus active WeChat chat input, clear any residual text, and paste ONLY — NEVER press Return.
              await pasteDraft(inst, text);
              const post = await capture(inst);
              const cmp = compareSessionFingerprints(pre, post, { editorMaxDiffPixels: null });
              if (!cmp.match) return { kind: 'session_changed' as const, cmp };
              const shot = await deps.captureInstanceScreenshot(inst, shotOpts);
              return { kind: 'ok' as const, fp: post, shot, invalidated };
            });
          } catch (e: any) {
            if (isInputBusy(e)) {
              rejectDraft('input_busy');
              return jsonTextResult(inputBusyPayload(id));
            }
            if (e instanceof InputCommandError && e.dispatched === 'no') {
              rejectDraft(e.code);
              return jsonTextResult({
                ok: false,
                error: e.code,
                instance_id: id,
                dispatched: 'no',
                detail: e.message,
                input_may_have_residual_draft: false,
                message: 'Nothing was typed into the instance; no draft_id issued.',
              });
            }
            if (pasteAttempted) {
              const msg = e instanceof Error ? e.message : String(e);
              auditWrite({ tool: toolName, instance_id: id, text_length: textLength, result: 'error', error: 'draft_failed_after_paste', duration_ms: state.now() - t0 });
              return jsonTextResult(
                {
                  ok: false,
                  error: 'draft_failed_after_paste',
                  instance_id: id,
                  detail: msg,
                  ...RESIDUAL_DRAFT_META,
                  message: 'The paste may have been (partially) applied but the draft could not be verified; no draft_id issued.',
                },
                true,
              );
            }
            throw e;
          }

          if (outcome.kind === 'header_blank') {
            rejectDraft('header_blank');
            return jsonTextResult({
              ok: false,
              error: 'header_blank',
              instance_id: inst.id,
              header_ink_pixels: outcome.fp.headerInkPixels,
              min_header_ink_pixels: MIN_HEADER_INK_PIXELS,
              header_region: outcome.fp.headerRegion,
              input_may_have_residual_draft: false,
              message:
                'WeChat chat header appears blank or obscured (insufficient title ink pixels); nothing was pasted and no draft_id issued.',
            });
          }
          if (outcome.kind === 'header_mismatch') {
            rejectDraft('session_header_mismatch');
            const fp = outcome.fp;
            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify({
                    ok: false,
                    error: 'session_header_mismatch',
                    instance_id: inst.id,
                    expected_header_digest: expectedDigest,
                    actual_header_digest: fp.headerDigest,
                    header_ink_pixels: fp.headerInkPixels,
                    input_may_have_residual_draft: false,
                    message:
                      'The open chat is not the one pinned by expected_header_digest (the attached image is the header that is open now); nothing was pasted and no draft_id issued.',
                  }),
                },
                {
                  type: 'image' as const,
                  data: encodeGrayPng(fp.headerGray, fp.headerRegion.width, fp.headerRegion.height).toString('base64'),
                  mimeType: 'image/png',
                },
              ],
            };
          }
          if (outcome.kind === 'session_changed') {
            rejectDraft('session_changed_during_draft');
            return jsonTextResult({
              ok: false,
              error: 'session_changed_during_draft',
              instance_id: inst.id,
              detail: outcome.cmp.detail,
              header_check: formatHeaderCheck(outcome.cmp.headerCheck),
              ...RESIDUAL_DRAFT_META,
              message:
                'The chat header or window changed while the draft was being pasted, so the text may sit in a different chat; no draft_id issued.',
            });
          }

          const { fp: fingerprint, shot } = outcome;
          const draft = state.draftStore.create(inst.id, textLength, fingerprint);
          const ttlSec = Math.max(1, Math.round((draft.expiresAt - draft.createdAt) / 1000));
          const headerPng = encodeGrayPng(fingerprint.headerGray, fingerprint.headerRegion.width, fingerprint.headerRegion.height);
          const editorPng = encodeGrayPng(fingerprint.editorGray, fingerprint.editorRegion.width, fingerprint.editorRegion.height);

          auditWrite({ tool: toolName, instance_id: id, text_length: textLength, result: 'ok', duration_ms: state.now() - t0 });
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
                  draft_id: draft.draftId,
                  expires_at: new Date(draft.expiresAt).toISOString(),
                  ttl_sec: ttlSec,
                  instance_id: inst.id,
                  text_length: textLength,
                  display_width: shot.displayWidth,
                  display_height: shot.displayHeight,
                  image_width: shot.imageWidth,
                  image_height: shot.imageHeight,
                  bytes: shot.bytes,
                  images: ['screenshot', 'header_native', 'editor_native'],
                  invalidated_drafts: outcome.invalidated,
                  fingerprint_summary: {
                    digest: fingerprint.digest,
                    header_digest: fingerprint.headerDigest,
                    header_ink_pixels: fingerprint.headerInkPixels,
                    editor_ink_pixels: countHeaderInkPixels(fingerprint.editorGray).inkPixels,
                    header_region: fingerprint.headerRegion,
                    editor_region: fingerprint.editorRegion,
                  },
                  wechat_window: shot.wechatWindow,
                }),
              },
              // Native 1:1 crops of exactly the bytes woc_confirm_send will compare pixel-for-pixel.
              { type: 'image' as const, data: headerPng.toString('base64'), mimeType: 'image/png' },
              { type: 'image' as const, data: editorPng.toString('base64'), mimeType: 'image/png' },
            ],
          };
        }

        case 'woc_draft_image': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const { mimeType, imageBuf, imageBytes } = parseDraftImageArgs(args);
          let expectedDigest: string | undefined;
          if (args.expected_header_digest !== undefined) {
            if (typeof args.expected_header_digest !== 'string' || !/^[0-9a-f]{32}$/.test(args.expected_header_digest)) {
              throw new Error('invalid_argument: expected_header_digest must be the 32-hex header_digest returned by woc_session_header');
            }
            expectedDigest = args.expected_header_digest;
          }
          const shotOpts = parseScreenshotArgs(args, false);

          const inst = deps.findInstance(id);
          if (!inst) {
            auditWrite({ tool: toolName, instance_id: id, text_length: imageBytes, result: 'rejected', error: 'instance_not_found', duration_ms: state.now() - t0 });
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const unsupportedDraft = unsupportedApp(toolName, inst, t0, true, imageBytes);
          if (unsupportedDraft) return unsupportedDraft;

          const guard = await checkWriteGuards(inst, false);
          if (!guard.ok) {
            auditWrite({ tool: toolName, instance_id: id, text_length: imageBytes, result: 'rejected', error: guard.error, duration_ms: state.now() - t0 });
            return jsonTextResult(guard.payload);
          }

          if (!deps.pasteDraftImageInInstance || !deps.captureSessionFingerprint) {
            throw new Error('draft image handlers not configured');
          }
          const capture = deps.captureSessionFingerprint;
          const pasteImg = deps.pasteDraftImageInInstance;
          const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
          const rejectDraft = (error: string) =>
            auditWrite({ tool: toolName, instance_id: id, text_length: imageBytes, result: 'rejected', error, duration_ms: state.now() - t0 });

          let pasteAttempted = false;
          let outcome:
            | { kind: 'header_blank'; fp: SessionFingerprint }
            | { kind: 'header_mismatch'; fp: SessionFingerprint }
            | { kind: 'session_changed'; cmp: FingerprintComparison }
            | { kind: 'ok'; fp: SessionFingerprint; shot: ScreenshotResult; invalidated: number };
          try {
            outcome = await withLock(inst, async () => {
              const pre = await capture(inst);
              if (pre.headerInkPixels < MIN_HEADER_INK_PIXELS) return { kind: 'header_blank' as const, fp: pre };
              if (expectedDigest && pre.headerDigest !== expectedDigest) return { kind: 'header_mismatch' as const, fp: pre };

              const invalidated = state.draftStore.invalidateInstance(inst.id);
              pasteAttempted = true;
              await pasteImg(inst, mimeType, imageBuf);
              if (DRAFT_IMAGE_SETTLE_MS > 0) await sleep(DRAFT_IMAGE_SETTLE_MS);
              const post = await capture(inst);
              const cmp = compareSessionFingerprints(pre, post, { editorMaxDiffPixels: null });
              if (!cmp.match) return { kind: 'session_changed' as const, cmp };
              const shot = await deps.captureInstanceScreenshot(inst, shotOpts);
              return { kind: 'ok' as const, fp: post, shot, invalidated };
            });
          } catch (e: any) {
            if (isInputBusy(e)) {
              rejectDraft('input_busy');
              return jsonTextResult(inputBusyPayload(id));
            }
            if (e instanceof InputCommandError && e.dispatched === 'no') {
              rejectDraft(e.code);
              return jsonTextResult({
                ok: false,
                error: e.code,
                instance_id: id,
                dispatched: 'no',
                detail: e.message,
                input_may_have_residual_draft: false,
                message: 'Nothing was pasted into the instance; no draft_id issued.',
              });
            }
            if (pasteAttempted) {
              const msg = e instanceof Error ? e.message : String(e);
              auditWrite({ tool: toolName, instance_id: id, text_length: imageBytes, result: 'error', error: 'draft_failed_after_paste', duration_ms: state.now() - t0 });
              return jsonTextResult(
                {
                  ok: false,
                  error: 'draft_failed_after_paste',
                  instance_id: id,
                  detail: msg,
                  ...RESIDUAL_DRAFT_META,
                  message: 'The image paste may have been (partially) applied but the draft could not be verified; no draft_id issued.',
                },
                true,
              );
            }
            throw e;
          }

          if (outcome.kind === 'header_blank') {
            rejectDraft('header_blank');
            return jsonTextResult({
              ok: false,
              error: 'header_blank',
              instance_id: inst.id,
              header_ink_pixels: outcome.fp.headerInkPixels,
              min_header_ink_pixels: MIN_HEADER_INK_PIXELS,
              header_region: outcome.fp.headerRegion,
              input_may_have_residual_draft: false,
              message:
                'WeChat chat header appears blank or obscured (insufficient title ink pixels); nothing was pasted and no draft_id issued.',
            });
          }
          if (outcome.kind === 'header_mismatch') {
            rejectDraft('session_header_mismatch');
            const fp = outcome.fp;
            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify({
                    ok: false,
                    error: 'session_header_mismatch',
                    instance_id: inst.id,
                    expected_header_digest: expectedDigest,
                    actual_header_digest: fp.headerDigest,
                    header_ink_pixels: fp.headerInkPixels,
                    input_may_have_residual_draft: false,
                    message:
                      'The open chat is not the one pinned by expected_header_digest (the attached image is the header that is open now); nothing was pasted and no draft_id issued.',
                  }),
                },
                {
                  type: 'image' as const,
                  data: encodeGrayPng(fp.headerGray, fp.headerRegion.width, fp.headerRegion.height).toString('base64'),
                  mimeType: 'image/png',
                },
              ],
            };
          }
          if (outcome.kind === 'session_changed') {
            rejectDraft('session_changed_during_draft');
            return jsonTextResult({
              ok: false,
              error: 'session_changed_during_draft',
              instance_id: inst.id,
              detail: outcome.cmp.detail,
              header_check: formatHeaderCheck(outcome.cmp.headerCheck),
              ...RESIDUAL_DRAFT_META,
              message:
                'The chat header or window changed while the image was being pasted; no draft_id issued.',
            });
          }

          const { fp: fingerprint, shot } = outcome;
          const draft = state.draftStore.create(inst.id, imageBytes, fingerprint);
          const ttlSec = Math.max(1, Math.round((draft.expiresAt - draft.createdAt) / 1000));
          const headerPng = encodeGrayPng(fingerprint.headerGray, fingerprint.headerRegion.width, fingerprint.headerRegion.height);
          const editorPng = encodeGrayPng(fingerprint.editorGray, fingerprint.editorRegion.width, fingerprint.editorRegion.height);

          auditWrite({ tool: toolName, instance_id: id, text_length: imageBytes, result: 'ok', duration_ms: state.now() - t0 });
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
                  draft_id: draft.draftId,
                  expires_at: new Date(draft.expiresAt).toISOString(),
                  ttl_sec: ttlSec,
                  instance_id: inst.id,
                  mime_type: mimeType,
                  image_bytes: imageBytes,
                  display_width: shot.displayWidth,
                  display_height: shot.displayHeight,
                  image_width: shot.imageWidth,
                  image_height: shot.imageHeight,
                  bytes: shot.bytes,
                  images: ['screenshot', 'header_native', 'editor_native'],
                  invalidated_drafts: outcome.invalidated,
                  fingerprint_summary: {
                    digest: fingerprint.digest,
                    header_digest: fingerprint.headerDigest,
                    header_ink_pixels: fingerprint.headerInkPixels,
                    editor_ink_pixels: countHeaderInkPixels(fingerprint.editorGray).inkPixels,
                    header_region: fingerprint.headerRegion,
                    editor_region: fingerprint.editorRegion,
                  },
                  wechat_window: shot.wechatWindow,
                }),
              },
              { type: 'image' as const, data: headerPng.toString('base64'), mimeType: 'image/png' },
              { type: 'image' as const, data: editorPng.toString('base64'), mimeType: 'image/png' },
            ],
          };
        }

        case 'woc_confirm_send': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const draftId = args.draft_id;
          if (typeof draftId !== 'string' || !draftId.trim() || draftId.length > 128) {
            throw new Error('invalid_argument: draft_id must be a non-empty string');
          }

          const residualMeta = RESIDUAL_DRAFT_META;

          // Atomically consume draft_id immediately so it can NEVER be replayed/retried.
          const draft = state.draftStore.consume(draftId.trim());
          if (!draft) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'draft_not_found', duration_ms: state.now() - t0 });
            return jsonTextResult({
              ok: false,
              error: 'draft_not_found',
              instance_id: id,
              ...residualMeta,
              message: 'Draft not found or already consumed. Create a new draft with woc_draft_reply or clear the input box with woc_discard_draft.',
            });
          }

          if (state.now() > draft.expiresAt) {
            auditWrite({ tool: toolName, instance_id: id, text_length: draft.textLength, result: 'rejected', error: 'draft_expired', duration_ms: state.now() - t0 });
            return jsonTextResult({
              ok: false,
              error: 'draft_expired',
              instance_id: id,
              ...residualMeta,
              message: 'Draft expired before confirmation. Create a new draft with woc_draft_reply or clear the input box with woc_discard_draft.',
            });
          }

          if (draft.instanceId !== id) {
            auditWrite({ tool: toolName, instance_id: id, text_length: draft.textLength, result: 'rejected', error: 'draft_instance_mismatch', duration_ms: state.now() - t0 });
            return jsonTextResult({
              ok: false,
              error: 'draft_instance_mismatch',
              instance_id: id,
              ...residualMeta,
              message: 'draft_id does not belong to this instance_id; draft has been consumed.',
            });
          }

          const inst = deps.findInstance(id);
          if (!inst) {
            auditWrite({ tool: toolName, instance_id: id, text_length: draft.textLength, result: 'rejected', error: 'instance_not_found', duration_ms: state.now() - t0 });
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id, ...residualMeta }, true);
          }
          const unsupportedConfirm = unsupportedApp(toolName, inst, t0, true, draft.textLength);
          if (unsupportedConfirm) return unsupportedConfirm;

          const guard = await checkWriteGuards(inst, true);
          if (!guard.ok) {
            auditWrite({ tool: toolName, instance_id: id, text_length: draft.textLength, result: 'rejected', error: guard.error, duration_ms: state.now() - t0 });
            return jsonTextResult({ ...guard.payload, ...residualMeta });
          }

          if (!deps.captureSessionFingerprint || !deps.sendReturnInInstance) {
            throw new Error('confirm send handlers not configured');
          }

          const auditConfirm = (result: 'ok' | 'rejected' | 'error', error?: string) =>
            auditWrite({ tool: toolName, instance_id: id, text_length: draft.textLength, result, ...(error ? { error } : {}), duration_ms: state.now() - t0 });

          try {
            // Verification, the single Return key and the post-send check all run under ONE input lock,
            // so no other panel-driven click / scroll / paste can land between "verified" and "sent".
            return await withLock(inst, () =>
              sendPinnedDraftUnderLock(inst, draft.fingerprint, draft.textLength, auditConfirm),
            );
          } catch (e: any) {
            if (isInputBusy(e)) {
              auditConfirm('rejected', 'input_busy');
              return jsonTextResult({ ...inputBusyPayload(id), sent: false, ...residualMeta });
            }
            const msg = e instanceof Error ? e.message : String(e);
            auditConfirm('error', 'confirm_check_failed');
            return jsonTextResult(
              {
                ok: false,
                error: 'confirm_check_failed',
                instance_id: id,
                sent: false,
                detail: msg,
                ...residualMeta,
                message: 'Verification could not be completed; Return was NOT pressed and the draft was consumed.',
              },
              true,
            );
          }
        }

        case 'woc_send_message': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const text = args.text;
          if (typeof text !== 'string' || text.length === 0 || text.length > MAX_DRAFT_TEXT_CHARS) {
            throw new Error(`invalid_argument: text must be a non-empty string (<= ${MAX_DRAFT_TEXT_CHARS} chars)`);
          }
          const digest = args.expected_header_digest;
          if (typeof digest !== 'string' || !/^[0-9a-f]{32}$/.test(digest)) {
            throw new Error('invalid_argument: expected_header_digest must be the 32-hex header_digest returned by woc_session_header');
          }
          const textLength = text.length;

          const inst = deps.findInstance(id);
          if (!inst) {
            auditWrite({ tool: toolName, instance_id: id, text_length: textLength, result: 'rejected', error: 'instance_not_found', duration_ms: state.now() - t0 });
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const unsupportedAutoSend = unsupportedApp(toolName, inst, t0, true, textLength);
          if (unsupportedAutoSend) return unsupportedAutoSend;

          const guard = await checkWriteGuards(inst, true);
          if (!guard.ok) {
            auditWrite({ tool: toolName, instance_id: id, text_length: textLength, result: 'rejected', error: guard.error, duration_ms: state.now() - t0 });
            return jsonTextResult(guard.payload);
          }

          if (!deps.captureSessionFingerprint || !deps.pasteDraftInInstance) {
            throw new Error('auto send handlers not configured');
          }
          const capture = deps.captureSessionFingerprint;
          const pasteDraft = deps.pasteDraftInInstance;
          const auditAuto = (result: 'ok' | 'rejected' | 'error', error?: string) =>
            auditWrite({ tool: toolName, instance_id: id, text_length: textLength, result, ...(error ? { error } : {}), duration_ms: state.now() - t0 });
          let pasteAttempted = false;

          try {
            // Pinning, paste, verification and the single Return all run under ONE input lock.
            return await withLock(inst, async () => {
              const pre = await capture(inst);
              if (pre.headerInkPixels < MIN_HEADER_INK_PIXELS) {
                auditAuto('rejected', 'header_blank');
                return jsonTextResult({
                  ok: false,
                  error: 'header_blank',
                  instance_id: inst.id,
                  header_ink_pixels: pre.headerInkPixels,
                  min_header_ink_pixels: MIN_HEADER_INK_PIXELS,
                  header_region: pre.headerRegion,
                  input_may_have_residual_draft: false,
                  message: 'WeChat chat header appears blank or obscured; nothing was pasted and no message was sent.',
                });
              }
              if (pre.headerDigest !== digest) {
                auditAuto('rejected', 'session_header_mismatch');
                return jsonTextResult({
                  ok: false,
                  error: 'session_header_mismatch',
                  instance_id: inst.id,
                  expected_header_digest: digest,
                  actual_header_digest: pre.headerDigest,
                  input_may_have_residual_draft: false,
                  message: 'The open chat is not the one pinned by expected_header_digest; nothing was pasted and no message was sent.',
                });
              }

              // Pasting overwrites the input box, so any pending draft_id for this instance is stale.
              state.draftStore.invalidateInstance(inst.id);
              pasteAttempted = true;
              await pasteDraft(inst, text);
              const post = await capture(inst);
              const cmp = compareSessionFingerprints(pre, post, { editorMaxDiffPixels: null });
              if (!cmp.match) {
                auditAuto('rejected', 'session_changed_during_send');
                return jsonTextResult({
                  ok: false,
                  error: 'session_changed_during_send',
                  instance_id: inst.id,
                  detail: cmp.detail,
                  ...RESIDUAL_DRAFT_META,
                  message: 'The chat header or window changed while the message was being pasted; nothing was sent.',
                });
              }

              return await sendPinnedDraftUnderLock(inst, post, textLength, auditAuto);
            });
          } catch (e: any) {
            if (isInputBusy(e)) {
              auditAuto('rejected', 'input_busy');
              return jsonTextResult({ ...inputBusyPayload(id), sent: false, ...RESIDUAL_DRAFT_META });
            }
            if (e instanceof InputCommandError && e.dispatched === 'no') {
              auditAuto('rejected', e.code);
              return jsonTextResult({
                ok: false,
                error: e.code,
                instance_id: id,
                sent: false,
                dispatched: 'no',
                detail: e.message,
                input_may_have_residual_draft: false,
                message: 'Nothing was typed into the instance; no message was sent.',
              });
            }
            if (pasteAttempted) {
              const msg = e instanceof Error ? e.message : String(e);
              auditAuto('error', 'send_failed_after_paste');
              return jsonTextResult(
                {
                  ok: false,
                  error: 'send_failed_after_paste',
                  instance_id: id,
                  detail: msg,
                  ...RESIDUAL_DRAFT_META,
                  message: 'The paste may have been (partially) applied and the send could not be completed; no message was confirmed.',
                },
                true,
              );
            }
            throw e;
          }
        }

        case 'woc_send_image': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const { mimeType, imageBuf, imageBytes } = parseDraftImageArgs(args);
          const digest = args.expected_header_digest;
          if (typeof digest !== 'string' || !/^[0-9a-f]{32}$/.test(digest)) {
            throw new Error('invalid_argument: expected_header_digest must be the 32-hex header_digest returned by woc_session_header');
          }

          const inst = deps.findInstance(id);
          if (!inst) {
            auditWrite({ tool: toolName, instance_id: id, text_length: imageBytes, result: 'rejected', error: 'instance_not_found', duration_ms: state.now() - t0 });
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const unsupportedSendImage = unsupportedApp(toolName, inst, t0, true, imageBytes);
          if (unsupportedSendImage) return unsupportedSendImage;

          const guard = await checkWriteGuards(inst, true);
          if (!guard.ok) {
            auditWrite({ tool: toolName, instance_id: id, text_length: imageBytes, result: 'rejected', error: guard.error, duration_ms: state.now() - t0 });
            return jsonTextResult(guard.payload);
          }

          if (!deps.captureSessionFingerprint || !deps.pasteDraftImageInInstance) {
            throw new Error('auto send image handlers not configured');
          }
          const capture = deps.captureSessionFingerprint;
          const pasteImg = deps.pasteDraftImageInInstance;
          const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
          const auditAuto = (result: 'ok' | 'rejected' | 'error', error?: string) =>
            auditWrite({ tool: toolName, instance_id: id, text_length: imageBytes, result, ...(error ? { error } : {}), duration_ms: state.now() - t0 });
          let pasteAttempted = false;

          try {
            // Pinning, image paste, verification and the single Return all run under ONE input lock.
            return await withLock(inst, async () => {
              const pre = await capture(inst);
              if (pre.headerInkPixels < MIN_HEADER_INK_PIXELS) {
                auditAuto('rejected', 'header_blank');
                return jsonTextResult({
                  ok: false,
                  error: 'header_blank',
                  instance_id: inst.id,
                  header_ink_pixels: pre.headerInkPixels,
                  min_header_ink_pixels: MIN_HEADER_INK_PIXELS,
                  header_region: pre.headerRegion,
                  input_may_have_residual_draft: false,
                  message: 'WeChat chat header appears blank or obscured; nothing was pasted and no image was sent.',
                });
              }
              if (pre.headerDigest !== digest) {
                auditAuto('rejected', 'session_header_mismatch');
                return jsonTextResult({
                  ok: false,
                  error: 'session_header_mismatch',
                  instance_id: inst.id,
                  expected_header_digest: digest,
                  actual_header_digest: pre.headerDigest,
                  input_may_have_residual_draft: false,
                  message: 'The open chat is not the one pinned by expected_header_digest; nothing was pasted and no image was sent.',
                });
              }

              // Pasting overwrites the input box, so any pending draft_id for this instance is stale.
              state.draftStore.invalidateInstance(inst.id);
              pasteAttempted = true;
              await pasteImg(inst, mimeType, imageBuf);
              if (DRAFT_IMAGE_SETTLE_MS > 0) await sleep(DRAFT_IMAGE_SETTLE_MS);
              const post = await capture(inst);
              const cmp = compareSessionFingerprints(pre, post, { editorMaxDiffPixels: null });
              if (!cmp.match) {
                auditAuto('rejected', 'session_changed_during_send');
                return jsonTextResult({
                  ok: false,
                  error: 'session_changed_during_send',
                  instance_id: inst.id,
                  detail: cmp.detail,
                  ...RESIDUAL_DRAFT_META,
                  message: 'The chat header or window changed while the image was being pasted; nothing was sent.',
                });
              }

              return await sendPinnedDraftUnderLock(inst, post, imageBytes, auditAuto);
            });
          } catch (e: any) {
            if (isInputBusy(e)) {
              auditAuto('rejected', 'input_busy');
              return jsonTextResult({ ...inputBusyPayload(id), sent: false, ...RESIDUAL_DRAFT_META });
            }
            if (e instanceof InputCommandError && e.dispatched === 'no') {
              auditAuto('rejected', e.code);
              return jsonTextResult({
                ok: false,
                error: e.code,
                instance_id: id,
                sent: false,
                dispatched: 'no',
                detail: e.message,
                input_may_have_residual_draft: false,
                message: 'Nothing was pasted into the instance; no image was sent.',
              });
            }
            if (pasteAttempted) {
              const msg = e instanceof Error ? e.message : String(e);
              auditAuto('error', 'send_failed_after_paste');
              return jsonTextResult(
                {
                  ok: false,
                  error: 'send_failed_after_paste',
                  instance_id: id,
                  detail: msg,
                  ...RESIDUAL_DRAFT_META,
                  message: 'The image paste may have been (partially) applied and the send could not be completed; no image was confirmed.',
                },
                true,
              );
            }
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
              message: kind === 'video' ? 'Prepared. Pass file_token to woc_send_video (single use, 10 min).' : 'Prepared as a generic file; woc_send_video will reject non-video tokens.',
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

        case 'woc_send_video': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          if (args.file_token !== undefined && args.video_token !== undefined) {
            throw new Error('invalid_argument: provide only one of file_token or the deprecated video_token');
          }
          const tokenValue = args.file_token !== undefined ? args.file_token : args.video_token;
          const hasToken = typeof tokenValue === 'string' && tokenValue.length > 0;
          const hasPathArg = args.path !== undefined;
          if (hasToken === hasPathArg) throw new Error('invalid_argument: provide exactly one of path or file_token');
          if (hasPathArg) {
            if (typeof args.path !== 'string' || !args.path.startsWith('/') || args.path.length > 1024 || /[\0\r\n]/.test(args.path)) {
              throw new Error('invalid_argument: path must be an absolute path inside the instance');
            }
          } else if (typeof tokenValue !== 'string' || !/^[a-f0-9]{32,64}$/.test(tokenValue)) {
            throw new Error('invalid_argument: file_token must be the token returned by woc_prepare_file');
          }
          let filePath = hasPathArg ? (args.path as string) : '';
          const mechanismArg = args.mechanism === undefined ? 'drag' : args.mechanism;
          if (mechanismArg !== 'drag' && mechanismArg !== 'dialog' && mechanismArg !== 'clipboard') {
            throw new Error('invalid_argument: mechanism must be one of drag, dialog, clipboard');
          }
          const mechanism = mechanismArg as VideoSendMechanism;
          const digest = args.expected_header_digest;
          if (typeof digest !== 'string' || !/^[0-9a-f]{32}$/.test(digest)) {
            throw new Error('invalid_argument: expected_header_digest must be the 32-hex header_digest returned by woc_session_header');
          }

          const inst = deps.findInstance(id);
          if (!inst) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'instance_not_found', duration_ms: state.now() - t0 });
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const unsupportedVideo = unsupportedApp(toolName, inst, t0, true);
          if (unsupportedVideo) return unsupportedVideo;

          const guard = await checkWriteGuards(inst, true);
          if (!guard.ok) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: guard.error, duration_ms: state.now() - t0 });
            return jsonTextResult(guard.payload);
          }

          let tokenName: string | undefined;
          if (hasToken) {
            const got = state.videoStore.consume(tokenValue as string, id);
            if ('error' in got) {
              auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: got.error, duration_ms: state.now() - t0 });
              return jsonTextResult({ ok: false, error: got.error, instance_id: id, message: 'Prepare a new file with woc_prepare_file.' }, true);
            }
            if (got.entry.kind !== 'video') {
              auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'unsupported_video_content', duration_ms: state.now() - t0 });
              return jsonTextResult(
                { ok: false, error: 'unsupported_video_content', instance_id: id, message: 'This token was prepared as a generic file; woc_send_video only accepts video tokens.' },
                true,
              );
            }
            filePath = got.entry.path;
            tokenName = got.entry.name;
          }

          const winInfo = await deps.wechatWindowInfo(inst);
          const win = winInfo.wechatWindow;
          if (!win) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'wechat_window_not_found', duration_ms: state.now() - t0 });
            return jsonTextResult({ ok: false, error: 'wechat_window_not_found', instance_id: id }, true);
          }

          const clampCoord = (v: unknown, fallback: number, max: number): number => {
            if (typeof v !== 'number' || !Number.isFinite(v)) return Math.round(fallback);
            return Math.min(max - 1, Math.max(0, Math.round(v)));
          };
          const sidebar = win.width >= 900 ? 355 : Math.round(win.width * 0.32);
          const dropX = clampCoord(args.drop_x, win.x + win.width * 0.55, winInfo.displayWidth);
          const dropY = clampCoord(args.drop_y, win.y + win.height * 0.45, winInfo.displayHeight);
          const attachX = clampCoord(args.attach_x, win.x + sidebar + 28, winInfo.displayWidth);
          const attachY = clampCoord(args.attach_y, win.y + win.height - 44, winInfo.displayHeight);

          if (!deps.captureSessionFingerprint) throw new Error('session fingerprint handler not configured');
          const capture = deps.captureSessionFingerprint;
          const dispatchVideo = deps.sendVideoInInstance ?? sendVideoInInstance;
          const fileName = tokenName || filePath.split('/').pop() || filePath;

          try {
            // Pin the chat, dispatch the file and restore the pointer under ONE input lock.
            return await withLock(inst, async () => {
              const fp = await capture(inst);
              if (fp.headerInkPixels < MIN_HEADER_INK_PIXELS) {
                auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'header_blank', duration_ms: state.now() - t0 });
                return jsonTextResult({
                  ok: false,
                  error: 'header_blank',
                  instance_id: inst.id,
                  header_ink_pixels: fp.headerInkPixels,
                  min_header_ink_pixels: MIN_HEADER_INK_PIXELS,
                  message: 'WeChat chat header appears blank or obscured; nothing was dispatched.',
                });
              }
              if (fp.headerDigest !== digest) {
                auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'session_header_mismatch', duration_ms: state.now() - t0 });
                return jsonTextResult({
                  ok: false,
                  error: 'session_header_mismatch',
                  instance_id: inst.id,
                  expected_header_digest: digest,
                  actual_header_digest: fp.headerDigest,
                  message: 'The open chat is not the one pinned by expected_header_digest; nothing was dispatched.',
                });
              }

              const human = humanInControl(inst);
              if (human) {
                auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'human_in_control', duration_ms: state.now() - t0 });
                return jsonTextResult({ ...human, dispatched: false });
              }

              // 拖拽会把视频先放进输入区再等回车；先清掉可能残留的文字，避免连它一起发出去。
              if (mechanism === 'drag' && deps.clearInputInInstance) {
                await deps.clearInputInInstance(inst);
              }
              state.draftStore.invalidateInstance(inst.id);
              const result = await dispatchVideo(inst, {
                path: filePath,
                mechanism,
                display: winInfo.display,
                winId: win.id,
                dropX,
                dropY,
                attachX,
                attachY,
                maxBytes: MAX_VIDEO_SEND_BYTES,
                allowedRoots: state.videoPathRoots,
              });
              const shot = await deps.captureInstanceScreenshot(inst, { maxWidth: 1280 });
              auditWrite({
                tool: toolName,
                instance_id: id,
                text_length: result.sizeBytes,
                result: 'ok',
                duration_ms: state.now() - t0,
              });
              return {
                content: [
                  { type: 'image' as const, data: shot.png.toString('base64'), mimeType: 'image/png' },
                  {
                    type: 'text' as const,
                    text: JSON.stringify({
                      ok: true,
                      dispatched: true,
                      send_verified: false,
                      instance_id: inst.id,
                      mechanism: result.mechanism,
                      stage: result.stage,
                      file_name: fileName,
                      size_bytes: result.sizeBytes,
                      drop_x: dropX,
                      drop_y: dropY,
                      display_width: shot.displayWidth,
                      display_height: shot.displayHeight,
                      message:
                        'Input was dispatched. WeChat acceptance/upload is NOT verified: inspect the attached screenshot before assuming the video message exists.',
                    }),
                  },
                ],
              };
            });
          } catch (e: any) {
            if (e instanceof VideoSendError) {
              auditWrite({
                tool: toolName,
                instance_id: id,
                result: e.dispatched === 'unknown' ? 'error' : 'rejected',
                error: e.code,
                duration_ms: state.now() - t0,
              });
              return jsonTextResult(
                {
                  ok: false,
                  error: e.code,
                  instance_id: id,
                  mechanism,
                  dispatched: e.dispatched,
                  detail: e.message,
                  send_verified: false,
                  message:
                    e.dispatched === 'unknown'
                      ? 'The dispatch may have been partially applied; inspect a screenshot before retrying (never auto-retry).'
                      : 'Nothing was dispatched to the instance.',
                },
                e.dispatched === 'unknown',
              );
            }
            if (isInputBusy(e)) {
              auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'input_busy', duration_ms: state.now() - t0 });
              return jsonTextResult({ ...inputBusyPayload(id), dispatched: false });
            }
            throw e;
          }
        }

        case 'woc_discard_draft': {
          const id = requireInstanceId(args);
          logInstanceId = id;
          const inst = deps.findInstance(id);
          if (!inst) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: 'instance_not_found', duration_ms: state.now() - t0 });
            return jsonTextResult({ ok: false, error: 'instance_not_found', instance_id: id }, true);
          }
          const unsupportedDiscard = unsupportedApp(toolName, inst, t0, true);
          if (unsupportedDiscard) return unsupportedDiscard;

          const guard = await checkWriteGuards(inst, false);
          if (!guard.ok) {
            auditWrite({ tool: toolName, instance_id: id, result: 'rejected', error: guard.error, duration_ms: state.now() - t0 });
            return jsonTextResult(guard.payload);
          }

          if (!deps.clearInputInInstance) {
            throw new Error('clearInputInInstance handler not configured');
          }

          const invalidatedDrafts = state.draftStore.invalidateInstance(inst.id);
          try {
            const clearInput = deps.clearInputInInstance;
            await withLock(inst, () => clearInput(inst));
          } catch (e: any) {
            const failed = inputFailureResult(toolName, id, e, invalidatedDrafts, t0);
            if (failed) return failed;
            throw e;
          }
          auditWrite({ tool: toolName, instance_id: id, result: 'ok', duration_ms: state.now() - t0 });
          return jsonTextResult({
            ok: true,
            instance_id: id,
            invalidated_drafts: invalidatedDrafts,
            input_cleared: true,
          });
        }

        default:
          log(`[mcp] tool=${toolName} instanceId=${logInstanceId} durationMs=${state.now() - t0} ok=false reason=unknown_tool`);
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

  return { tools: activeTools, instructions, callTool };
}

// MCP_EDITOR_MAX_DIFF_PIXELS: optional calibration override for the editor fingerprint tolerance.
export function parseEditorMaxDiffEnv(raw: string | undefined): number | undefined | 'invalid' {
  if (raw === undefined || raw.trim() === '') return undefined;
  if (!/^[0-9]{1,6}$/.test(raw.trim())) return 'invalid';
  const n = Number(raw.trim());
  return n <= MAX_EDITOR_MAX_DIFF_PIXELS ? n : 'invalid';
}

export function registerMcp(
  app: FastifyInstance,
  deps: McpDeps,
): { enabled: boolean; allowWrite: boolean; allowAutoSend: boolean; allowDbRead: boolean } {
  const token = (deps.authToken ?? process.env.MCP_AUTH_TOKEN ?? '').trim();
  const allowWrite = deps.allowWrite !== undefined ? deps.allowWrite === true : process.env.MCP_ALLOW_WRITE === '1';
  const allowDbRead = deps.allowDbRead !== undefined ? deps.allowDbRead === true : process.env.MCP_ALLOW_DB_READ === '1';
  // Auto-send is a second switch: it can never be on while write tools are off.
  const allowAutoSend =
    allowWrite &&
    (deps.allowAutoSend !== undefined ? deps.allowAutoSend === true : process.env.MCP_ALLOW_AUTO_SEND === '1');
  const log = deps.log ?? ((line: string) => console.log(line));
  // 媒体下载链接的对外 origin（见 mediaOrigin）；空 = 按请求推导
  const mediaPublicUrl = (process.env.WOC_PUBLIC_URL ?? '').trim();

  if (!token) {
    log('[mcp] disabled (MCP_AUTH_TOKEN not set)');
    return { enabled: false, allowWrite: false, allowAutoSend: false, allowDbRead: false };
  }

  const now = deps.now ?? (() => Date.now());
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
  const confirmFocusCheck =
    deps.confirmFocusCheck !== undefined ? deps.confirmFocusCheck : process.env.MCP_CONFIRM_FOCUS_CHECK !== '0';
  const videoPathRoots = (process.env.MCP_VIDEO_PATH_ROOTS ?? '/config/Desktop:/config/.woc-mcp')
    .split(':')
    .map((r) => r.trim())
    .filter((r) => r.startsWith('/') && !r.split('/').includes('..'));
  const state: McpRuntimeState = {
    allowWrite,
    allowDbRead,
    allowAutoSend,
    videoPathRoots: videoPathRoots.length > 0 ? videoPathRoots : ['/config/Desktop', '/config/.woc-mcp'],
    videoStore: new VideoTokenStore({ ttlMs: deps.videoTokenTtlMs, now }),
    editorMaxDiffPixels,
    confirmFocusCheck,
    draftStore: new DraftStore({ ttlMs: deps.draftTtlMs, now }),
    rateLimiter: new WriteRateLimiter(deps.rateLimits, now),
    dbRate: new Map(),
    now,
  };

  const runner = createToolRunner(deps, state);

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
    if (!verifyBearerToken(authHeader, token)) {
      reply.header('WWW-Authenticate', 'Bearer');
      return reply.code(401).send({ error: 'Unauthorized' });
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
            instructions: runner.instructions,
          };
          break;
        }
        case 'ping':
          result = {};
          break;
        case 'tools/list':
          result = { tools: runner.tools };
          break;
        case 'tools/call': {
          const name = msg.params?.name;
          if (typeof name !== 'string' || !name) return rpcError(-32602, 'Invalid params: name is required');
          result = await runner.callTool(name, msg.params?.arguments, mediaOrigin(mediaPublicUrl, req));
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
    `[mcp] Streamable HTTP endpoint enabled at POST /mcp (allowWrite=${allowWrite}, allowAutoSend=${allowAutoSend}, allowDbRead=${allowDbRead}` +
      (allowWrite ? `, editorMaxDiffPixels=${editorMaxDiffPixels}, confirmFocusCheck=${confirmFocusCheck}` : '') +
      ')',
  );
  return { enabled: true, allowWrite, allowAutoSend, allowDbRead };
}
