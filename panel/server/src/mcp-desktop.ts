// MCP 端点（mcp.ts）用到的实例桌面原语：窗口信息、内存截图、点击 / 滚动、微信会话指纹、起草与发送回车。
// 全部经 docker exec 在实例里跑 xdotool / xclip / ffmpeg（都是实例镜像自带的，R5：缺了就明说要升级实例）；
// 图像只在内存里，不落盘（R3）；所有输入脚本在实例内限时执行，超时即整组杀掉，不会在返回之后才触发。
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';
import { instanceAppType, type Instance } from './store.js';
import {
  CLIP_DIR,
  CLIP_SAVE,
  X_PRELUDE,
  XDO_RELEASE_MODS,
  cancelClipRestore,
  dockerClient as docker,
  execCreate,
  instanceAcceptsLargePng,
  pasteImageInInstance,
  scheduleClipRestore,
  withClipLock,
  xdoKey,
} from './docker.js';

const RELEASE_MODS = `xdotool keyup --delay 0 ${XDO_RELEASE_MODS}`;
const TOOLS_MISSING_HINT = '实例镜像里缺少 MCP 需要的工具（xdotool / xclip / ffmpeg），请先升级实例';

// ---------- 只读能力（docker ping / X11 窗口信息 / 内存 PNG 截屏） ----------
export const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024; // 4 MiB 硬上限，防大帧撑爆内存

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WechatWindowRect extends WindowRect {
  id: string;
  title: string;
}

export interface WechatWindowInfo {
  display: string;
  displayWidth: number;
  displayHeight: number;
  wechatWindow: WechatWindowRect | null;
}

export interface ScreenshotCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotOptions {
  maxWidth?: number; // 默认 1280；0 表示原生分辨率不缩放
  crop?: ScreenshotCrop; // 原生屏幕坐标，按显示尺寸裁剪
}

export interface ScreenshotResult {
  png: Buffer;
  displayWidth: number;
  displayHeight: number;
  imageWidth: number;
  imageHeight: number;
  maxWidth: number;
  crop: ScreenshotCrop | null;
  wechatWindow: WechatWindowRect | null;
  bytes: number;
  durationMs: number;
}

// 探测 docker-socket-proxy / Docker daemon 连通性（只读 ping，不抛错）。
export async function dockerHealthy(timeoutMs = 3000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      docker.ping(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('docker ping timeout')), timeoutMs);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 解析 PNG IHDR 宽高并校验 PNG 魔数（前 24 字节）。
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export function parsePngDimensions(buf: Buffer): { width: number; height: number } {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('截屏输出不是有效的 PNG 图片');
  }
  if (buf.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('PNG 缺少 IHDR 头');
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384) {
    throw new Error(`PNG 尺寸非法：${width}x${height}`);
  }
  return { width, height };
}

// 校验并按屏幕边界裁剪截屏区域（原生像素坐标）。
export function clampScreenshotCrop(
  crop: ScreenshotCrop,
  displayWidth: number,
  displayHeight: number,
): ScreenshotCrop {
  if (
    !crop ||
    !Number.isFinite(crop.x) ||
    !Number.isFinite(crop.y) ||
    !Number.isFinite(crop.width) ||
    !Number.isFinite(crop.height)
  ) {
    throw new Error('crop 参数必须是有限数字 { x, y, width, height }');
  }
  if (crop.width <= 0 || crop.height <= 0) {
    throw new Error('crop 的 width 和 height 必须大于 0');
  }
  const x = Math.min(Math.max(0, Math.round(crop.x)), displayWidth - 1);
  const y = Math.min(Math.max(0, Math.round(crop.y)), displayHeight - 1);
  const width = Math.min(Math.max(1, Math.round(crop.width)), displayWidth - x);
  const height = Math.min(Math.max(1, Math.round(crop.height)), displayHeight - y);
  return { x, y, width, height };
}

// 解析 WECHAT_WINDOW_INFO_SCRIPT 输出。
export function parseWechatWindowInfo(raw: string): WechatWindowInfo {
  let display = ':1';
  let displayWidth = 0;
  let displayHeight = 0;
  let wechatWindow: WechatWindowRect | null = null;

  for (const line of raw.split('\n')) {
    const trimmed = line.trimEnd();
    if (!trimmed) continue;
    if (trimmed.startsWith('DISPLAY\t')) {
      const parts = trimmed.split('\t');
      if (parts.length >= 4) {
        display = parts[1] || ':1';
        displayWidth = Number(parts[2]) || 0;
        displayHeight = Number(parts[3]) || 0;
      }
    } else if (trimmed.startsWith('WINDOW\t')) {
      const parts = trimmed.split('\t');
      if (parts.length >= 7) {
        const x = Number(parts[2]);
        const y = Number(parts[3]);
        const width = Number(parts[4]);
        const height = Number(parts[5]);
        if (Number.isFinite(x) && Number.isFinite(y) && width > 0 && height > 0) {
          wechatWindow = {
            id: parts[1],
            x,
            y,
            width,
            height,
            title: parts.slice(6).join('\t'),
          };
        }
      }
    }
  }

  if (displayWidth <= 0 || displayHeight <= 0) {
    throw new Error('无法获取实例 X11 显示分辨率');
  }
  return { display, displayWidth, displayHeight, wechatWindow };
}

const WECHAT_WINDOW_INFO_SCRIPT = [
  'set -eu',
  'display="${DISPLAY:-}"',
  'if [ -z "$display" ]; then for x in /tmp/.X11-unix/X*; do [ -e "$x" ] || continue; display=":${x##*X}"; break; done; fi',
  'export DISPLAY="${display:-:1}"',
  'sw=""; sh=""',
  'if command -v xdotool >/dev/null 2>&1; then read -r sw sh <<<"$(xdotool getdisplaygeometry 2>/dev/null || true)"; fi',
  'if [ -z "$sw" ] || [ -z "$sh" ]; then',
  '  read -r sw sh <<<"$(xdpyinfo 2>/dev/null | awk \'/dimensions:/ {split($2,a,"x"); print a[1], a[2]; exit}\')"',
  'fi',
  'printf "DISPLAY\\t%s\\t%s\\t%s\\n" "$DISPLAY" "${sw:-0}" "${sh:-0}"',
  'if command -v xdotool >/dev/null 2>&1; then',
  '  best_pref=0; best_area=0; best_id=""; best_x=0; best_y=0; best_w=0; best_h=0; best_title=""',
  '  ids="$(xdotool search --onlyvisible --class \'^wechat$\' 2>/dev/null || xdotool search --onlyvisible --class \'wechat\' 2>/dev/null || true)"',
  '  for c in $ids; do',
  '    X=0; Y=0; WIDTH=0; HEIGHT=0',
  '    eval "$(xdotool getwindowgeometry --shell "$c" 2>/dev/null | grep -E \'^(X|Y|WIDTH|HEIGHT)=-?[0-9]+$\' || true)"',
  '    [ "${WIDTH:-0}" -gt 0 ] && [ "${HEIGHT:-0}" -gt 0 ] || continue',
  '    title="$(xdotool getwindowname "$c" 2>/dev/null | tr \'\\r\\n\\t\' \'   \' || true)"',
  '    pref=0',
  '    case "$title" in 微信|Weixin|WeChat) pref=1 ;; esac',
  '    area=$((WIDTH * HEIGHT))',
  '    if [ "$pref" -gt "$best_pref" ] || { [ "$pref" -eq "$best_pref" ] && [ "$area" -gt "$best_area" ]; }; then',
  '      best_pref=$pref; best_area=$area; best_id=$c; best_x=$X; best_y=$Y; best_w=$WIDTH; best_h=$HEIGHT; best_title=$title',
  '    fi',
  '  done',
  '  if [ -n "$best_id" ]; then',
  '    printf "WINDOW\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$best_id" "$best_x" "$best_y" "$best_w" "$best_h" "$best_title"',
  '  fi',
  'fi',
].join('\n');

// 查询运行中实例的 X11 显示尺寸与微信主窗口几何信息（只读，不启动容器）。
export async function wechatWindowInfo(inst: Instance): Promise<WechatWindowInfo> {
  const res = await execInputScript(inst, WECHAT_WINDOW_INFO_SCRIPT, [], 6);
  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || `读取窗口信息失败，退出码 ${res.exitCode}`).trim().slice(0, 300));
  }
  return parseWechatWindowInfo(res.stdout);
}

// 收集 docker exec 多路复用流中的原始 stdout 字节（供 execCaptureBuffer 使用并可独立单测）。
// 关键：在 TCP docker-socket-proxy 上，hijacked socket 往往在 'end' 后立即触发 'close'，
// 此时 exec.inspect() 仍在异步等待中；必须同步置 ended=true，避免 'close' 误判为异常中断。
export function collectDemuxedStream(
  stream: NodeJS.EventEmitter & { destroy: () => void },
  demux: (
    s: any,
    stdout: { write: (b: Buffer) => void },
    stderr: { write: (b: Buffer) => void },
  ) => void,
  inspectExec: () => Promise<{ Running?: boolean; ExitCode?: number | null }>,
  opts: { timeoutMs?: number; maxBytes?: number; label?: string } = {},
): Promise<Buffer> {
  const timeoutMs = opts.timeoutMs ?? 10000;
  const maxBytes = opts.maxBytes ?? MAX_SCREENSHOT_BYTES;
  const label = opts.label ?? '截屏';
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let ended = false;
    let totalBytes = 0;
    const outChunks: Buffer[] = [];
    let err = '';
    const errDecoder = new StringDecoder('utf8');

    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      stream.destroy();
      reject(e);
    };

    const timer = timeoutMs
      ? setTimeout(() => fail(new Error(`${label}执行超时`)), timeoutMs)
      : undefined;

    const stdout = {
      write: (b: Buffer) => {
        if (settled) return;
        totalBytes += b.length;
        if (totalBytes > maxBytes) {
          fail(new Error(`${label}结果超出上限（>${maxBytes} 字节）`));
          return;
        }
        outChunks.push(Buffer.from(b));
      },
    };
    const stderr = {
      write: (b: Buffer) => {
        if (err.length < 4096) err += errDecoder.write(b);
      },
    };

    demux(stream, stdout, stderr);
    stream.on('close', () => {
      if (!ended && !settled) fail(new Error(`${label}连接异常中断`));
    });
    stream.on('end', async () => {
      ended = true;
      if (settled) return;
      err += errDecoder.end();
      try {
        const info = await inspectExec();
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (info.Running || info.ExitCode == null) {
          reject(new Error(`无法确认${label}进程已结束`));
          return;
        }
        if (info.ExitCode !== 0) {
          reject(new Error((err || `${label}命令失败，退出码 ${info.ExitCode}`).trim()));
          return;
        }
        resolve(Buffer.concat(outChunks));
      } catch (e: any) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
    stream.on('error', (e: any) => fail(e instanceof Error ? e : new Error(String(e))));
  });
}

// 在实例容器内执行命令并直接收集原始二进制 stdout（用于内存截屏/视频抽帧，带超时和字节上限）。
async function execCaptureBuffer(
  inst: Instance,
  cmd: string[],
  user = 'abc',
  timeoutMs = 10000,
  maxBytes = MAX_SCREENSHOT_BYTES,
  label = '截屏',
): Promise<Buffer> {
  const c = docker.getContainer(inst.containerName);
  const exec = await execCreate(c, { Cmd: cmd, AttachStdout: true, AttachStderr: true, Tty: false, User: user });
  const stream = await exec.start({ hijack: true, stdin: false });
  return collectDemuxedStream(
    stream,
    (s, stdout, stderr) => docker.modem.demuxStream(s, stdout as any, stderr as any),
    () => exec.inspect(),
    { timeoutMs, maxBytes, label },
  );
}

// ---------- 受控输入脚本执行（限时必杀 + 区分「确定没执行」与「结果未知」） ----------
export interface ScriptResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

// dispatched='no'：确定没有任何点击 / 滚轮 / 按键发出；'unknown'：可能已部分执行。
export class InputCommandError extends Error {
  readonly code: 'input_timeout' | 'focus_mismatch' | 'input_precondition_failed' | 'input_failed';
  readonly dispatched: 'no' | 'unknown';

  constructor(code: InputCommandError['code'], dispatched: InputCommandError['dispatched'], message: string) {
    super(message);
    this.name = 'InputCommandError';
    this.code = code;
    this.dispatched = dispatched;
  }
}

export const INPUT_KILL_AFTER_SEC = 8;
// 脚本内约定的「前置条件不满足」退出码：这些分支都在第一个点击 / 按键之前退出。
// 3=找不到微信主窗口或输入框不可见；4=活动窗口不是微信主窗口；5=指针未到达目标坐标；127=缺少命令。
const INPUT_PRECONDITION_EXIT_CODES = new Set([3, 4, 5, 127]);

// 收集 docker exec 的退出码与输出：非零退出码不抛错，交给 assertInputOk 判定。
export function collectScriptResult(
  stream: NodeJS.EventEmitter & { destroy: () => void },
  demux: (
    s: any,
    stdout: { write: (b: Buffer) => void },
    stderr: { write: (b: Buffer) => void },
  ) => void,
  inspectExec: () => Promise<{ Running?: boolean; ExitCode?: number | null }>,
  opts: { timeoutMs: number },
): Promise<ScriptResult> {
  return new Promise<ScriptResult>((resolve, reject) => {
    let settled = false;
    let ended = false;
    let out = '';
    let err = '';
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');

    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.destroy();
      reject(e);
    };
    const timer = setTimeout(() => fail(new Error('命令结果未知：执行超时')), opts.timeoutMs);

    demux(
      stream,
      { write: (b: Buffer) => { if (out.length < 4096) out += outDecoder.write(b); } },
      { write: (b: Buffer) => { if (err.length < 4096) err += errDecoder.write(b); } },
    );
    stream.on('close', () => {
      if (!ended) fail(new Error('命令结果未知：连接关闭'));
    });
    stream.on('end', async () => {
      ended = true;
      if (settled) return;
      try {
        const info = await inspectExec();
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (info.Running || info.ExitCode == null) {
          reject(new Error('命令结果未知：无法确认执行已结束'));
          return;
        }
        resolve({ exitCode: info.ExitCode, stdout: out + outDecoder.end(), stderr: err + errDecoder.end() });
      } catch (e: any) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
    stream.on('error', (e: any) => fail(e instanceof Error ? e : new Error(String(e))));
  });
}

// 在实例容器内以 `timeout -k 1 N bash -c script` 执行输入脚本：超过 N 秒整组进程被 SIGTERM（再 1 秒 SIGKILL），
// 所以调用返回之后不会再有迟到的点击 / 按键；面板侧超时比容器内再多留 3 秒。
async function execInputScript(
  inst: Instance,
  script: string,
  args: string[],
  killAfterSec: number,
): Promise<ScriptResult> {
  const c = docker.getContainer(inst.containerName);
  const cmd = ['timeout', '-k', '1', String(killAfterSec), 'bash', '-c', script, ...args];
  const exec = await execCreate(c, { Cmd: cmd, AttachStdout: true, AttachStderr: true, Tty: false, User: 'abc' });
  const stream = await exec.start({ hijack: true, stdin: false });
  return collectScriptResult(
    stream,
    (s, stdout, stderr) => docker.modem.demuxStream(s, stdout as any, stderr as any),
    () => exec.inspect(),
    { timeoutMs: (killAfterSec + 3) * 1000 },
  );
}

export function assertInputOk(res: ScriptResult, what: string): void {
  if (res.exitCode === 0) return;
  const detail = (res.stderr || res.stdout).trim().slice(0, 300);
  if (res.exitCode === 124 || res.exitCode === 137) {
    throw new InputCommandError(
      'input_timeout',
      'unknown',
      `${what}超时：容器内进程已被终止，不会延迟触发；是否已部分执行未知`,
    );
  }
  if (res.exitCode === 127) throw new InputCommandError('input_precondition_failed', 'no', TOOLS_MISSING_HINT);
  if (INPUT_PRECONDITION_EXIT_CODES.has(res.exitCode)) {
    throw new InputCommandError(
      res.exitCode === 4 ? 'focus_mismatch' : 'input_precondition_failed',
      'no',
      detail || `${what}前置条件不满足（退出码 ${res.exitCode}）`,
    );
  }
  throw new InputCommandError('input_failed', 'unknown', detail || `${what}失败（退出码 ${res.exitCode}）`);
}

const SCREENSHOT_CAPTURE_SCRIPT = [
  'set -eu',
  'display="$1"; cap_w="$2"; cap_h="$3"; cap_x="$4"; cap_y="$5"; scale_w="$6"',
  'export DISPLAY="$display"',
  'command -v ffmpeg >/dev/null 2>&1 || { echo "实例镜像里没有 ffmpeg，请先升级实例" >&2; exit 127; }',
  'if [ "$scale_w" -gt 0 ] && [ "$cap_w" -gt "$scale_w" ]; then',
  '  exec ffmpeg -loglevel error -f x11grab -video_size "${cap_w}x${cap_h}" -i "${display}+${cap_x},${cap_y}" -vframes 1 -vf "scale=${scale_w}:-1" -f image2pipe -vcodec png -',
  'else',
  '  exec ffmpeg -loglevel error -f x11grab -video_size "${cap_w}x${cap_h}" -i "${display}+${cap_x},${cap_y}" -vframes 1 -f image2pipe -vcodec png -',
  'fi',
].join('\n');

// 内存截屏：单次 docker exec 经 ffmpeg x11grab 输出 PNG 流，不落盘、不打印图片内容。
export async function captureInstanceScreenshot(
  inst: Instance,
  opts: ScreenshotOptions = {},
): Promise<ScreenshotResult> {
  const t0 = Date.now();
  const winInfo = await wechatWindowInfo(inst);
  const clampedCrop = opts.crop
    ? clampScreenshotCrop(opts.crop, winInfo.displayWidth, winInfo.displayHeight)
    : null;
  const rect = clampedCrop ?? { x: 0, y: 0, width: winInfo.displayWidth, height: winInfo.displayHeight };
  const maxWidth = opts.maxWidth === undefined ? 1280 : Math.max(0, Math.round(opts.maxWidth));
  if (!/^:[0-9]+(\.[0-9]+)?$/.test(winInfo.display)) {
    throw new Error('实例 DISPLAY 名称非法');
  }

  const png = await execCaptureBuffer(
    inst,
    [
      'bash',
      '-c',
      SCREENSHOT_CAPTURE_SCRIPT,
      'woc-screenshot',
      winInfo.display,
      String(rect.width),
      String(rect.height),
      String(rect.x),
      String(rect.y),
      String(maxWidth),
    ],
    'abc',
    10000,
    MAX_SCREENSHOT_BYTES,
  );

  const dims = parsePngDimensions(png);
  return {
    png,
    displayWidth: winInfo.displayWidth,
    displayHeight: winInfo.displayHeight,
    imageWidth: dims.width,
    imageHeight: dims.height,
    maxWidth,
    crop: clampedCrop,
    wechatWindow: winInfo.wechatWindow,
    bytes: png.length,
    durationMs: Date.now() - t0,
  };
}

// ---------- 受控写操作 MCP 辅助能力（点击 / 滚动 / 会话指纹） ----------
export type MouseButton = 'left' | 'right' | 'middle';
export type ScrollDirection = 'up' | 'down' | 'left' | 'right';

export class DisplaySizeMismatchError extends Error {
  readonly code = 'display_size_mismatch';
  readonly expectedWidth: number;
  readonly expectedHeight: number;
  readonly actualWidth: number;
  readonly actualHeight: number;

  constructor(expectedWidth: number, expectedHeight: number, actualWidth: number, actualHeight: number) {
    super(
      `显示分辨率已变化：预期 ${expectedWidth}x${expectedHeight}，当前实际 ${actualWidth}x${actualHeight}`,
    );
    this.name = 'DisplaySizeMismatchError';
    this.expectedWidth = expectedWidth;
    this.expectedHeight = expectedHeight;
    this.actualWidth = actualWidth;
    this.actualHeight = actualHeight;
  }
}

export interface ClickOptions {
  x: number;
  y: number;
  displayWidth: number;
  displayHeight: number;
  button?: MouseButton;
  doubleClick?: boolean;
}

export interface ScrollOptions {
  x: number;
  y: number;
  displayWidth: number;
  displayHeight: number;
  direction: ScrollDirection;
  clicks?: number;
}

// 移动指针后核对落点再点击。不用 `mousemove --sync`：xdotool 3.20160805（Debian bookworm）的 --sync 是
// 「等指针离开原位置」，指针本来就在目标坐标时会空等 500×30ms=15s —— 同一坐标连续两次点击 / 滚动必然超时。
const MOVE_POINTER_LINES = [
  'xdotool mousemove "$x" "$y"',
  'sleep 0.05',
  'X=""; Y=""',
  'eval "$(xdotool getmouselocation --shell | grep -E \'^(X|Y)=[0-9]+$\')"',
  'if [ "$X" != "$x" ] || [ "$Y" != "$y" ]; then echo "pointer_not_at_target actual=${X:-?},${Y:-?} target=$x,$y" >&2; exit 5; fi',
];

export const CLICK_SCRIPT = [
  'set -eu',
  'display="$1"; x="$2"; y="$3"; btn="$4"; dbl="$5"',
  'export DISPLAY="$display"',
  'command -v xdotool >/dev/null 2>&1 || { echo "xdotool not installed in instance image" >&2; exit 127; }',
  RELEASE_MODS,
  ...MOVE_POINTER_LINES,
  'if [ "$dbl" = "1" ]; then',
  '  xdotool click --repeat 2 --delay 80 "$btn"',
  'else',
  '  xdotool click "$btn"',
  'fi',
].join('\n');

export const SCROLL_SCRIPT = [
  'set -eu',
  'display="$1"; x="$2"; y="$3"; btn="$4"; clicks="$5"',
  'export DISPLAY="$display"',
  'command -v xdotool >/dev/null 2>&1 || { echo "xdotool not installed in instance image" >&2; exit 127; }',
  RELEASE_MODS,
  ...MOVE_POINTER_LINES,
  'xdotool click --repeat "$clicks" --delay 40 "$btn"',
].join('\n');

const MOUSE_BUTTON_MAP: Record<MouseButton, string> = {
  left: '1',
  middle: '2',
  right: '3',
};

const SCROLL_BUTTON_MAP: Record<ScrollDirection, string> = {
  up: '4',
  down: '5',
  left: '6',
  right: '7',
};

export async function clickInInstance(
  inst: Instance,
  opts: ClickOptions,
): Promise<{ displayWidth: number; displayHeight: number }> {
  const btn = MOUSE_BUTTON_MAP[opts.button ?? 'left'];
  if (!btn) throw new Error('鼠标按键名不合法');
  {
    const winInfo = await wechatWindowInfo(inst);
    if (winInfo.displayWidth !== opts.displayWidth || winInfo.displayHeight !== opts.displayHeight) {
      throw new DisplaySizeMismatchError(
        opts.displayWidth,
        opts.displayHeight,
        winInfo.displayWidth,
        winInfo.displayHeight,
      );
    }
    const x = Math.round(opts.x);
    const y = Math.round(opts.y);
    if (x < 0 || x >= winInfo.displayWidth || y < 0 || y >= winInfo.displayHeight) {
      throw new Error(`点击坐标越界：(${x}, ${y}) 超出 ${winInfo.displayWidth}x${winInfo.displayHeight}`);
    }
    if (!/^:[0-9]+(\.[0-9]+)?$/.test(winInfo.display)) {
      throw new Error('实例 DISPLAY 名称非法');
    }
    assertInputOk(
      await execInputScript(
        inst,
        CLICK_SCRIPT,
        ['woc-click', winInfo.display, String(x), String(y), btn, opts.doubleClick ? '1' : '0'],
        INPUT_KILL_AFTER_SEC,
      ),
      '点击',
    );
    return { displayWidth: winInfo.displayWidth, displayHeight: winInfo.displayHeight };
  }
}

export async function scrollInInstance(
  inst: Instance,
  opts: ScrollOptions,
): Promise<{ displayWidth: number; displayHeight: number }> {
  const btn = SCROLL_BUTTON_MAP[opts.direction];
  if (!btn) throw new Error('滚动方向不合法');
  const clicks = opts.clicks ?? 3;
  if (!Number.isInteger(clicks) || clicks < 1 || clicks > 20) {
    throw new Error('滚动步数必须为 1-20 的整数');
  }
  {
    const winInfo = await wechatWindowInfo(inst);
    if (winInfo.displayWidth !== opts.displayWidth || winInfo.displayHeight !== opts.displayHeight) {
      throw new DisplaySizeMismatchError(
        opts.displayWidth,
        opts.displayHeight,
        winInfo.displayWidth,
        winInfo.displayHeight,
      );
    }
    const x = Math.round(opts.x);
    const y = Math.round(opts.y);
    if (x < 0 || x >= winInfo.displayWidth || y < 0 || y >= winInfo.displayHeight) {
      throw new Error(`滚动坐标越界：(${x}, ${y}) 超出 ${winInfo.displayWidth}x${winInfo.displayHeight}`);
    }
    if (!/^:[0-9]+(\.[0-9]+)?$/.test(winInfo.display)) {
      throw new Error('实例 DISPLAY 名称非法');
    }
    assertInputOk(
      await execInputScript(
        inst,
        SCROLL_SCRIPT,
        ['woc-scroll', winInfo.display, String(x), String(y), btn, String(clicks)],
        INPUT_KILL_AFTER_SEC,
      ),
      '滚动',
    );
    return { displayWidth: winInfo.displayWidth, displayHeight: winInfo.displayHeight };
  }
}

// ---------- 视频消息发送（实验性）：三种派发机制，都只能确认「已派发」 ----------
export type VideoSendMechanism = 'drag' | 'dialog' | 'clipboard';

export interface VideoSendOptions {
  path: string;
  mechanism: VideoSendMechanism;
  display: string;
  winId: string;
  dropX: number; // 拖放 / 粘贴目标（原生屏幕坐标）
  dropY: number;
  attachX: number; // 「文件」按钮（dialog 机制）
  attachY: number;
  maxBytes: number;
  allowedRoots: string[]; // 允许的实例内目录前缀（共享目录可在这里放开）
}

export interface VideoSendResult {
  mechanism: VideoSendMechanism;
  stage: string;
  sizeBytes: number;
  resolvedPath: string;
}

// 视频发送失败：dispatched='no' 表示确定没有向界面发出任何输入（路径校验、缺少工具、找不到拖放源等）。
export class VideoSendError extends Error {
  readonly code: string;
  readonly dispatched: 'no' | 'unknown';
  constructor(code: string, dispatched: 'no' | 'unknown', message: string) {
    super(message);
    this.name = 'VideoSendError';
    this.code = code;
    this.dispatched = dispatched;
  }
}

export const VIDEO_SEND_SCRIPT = [
  'set -eu',
  'path="$1"; mech="$2"; display="$3"; win="$4"; dropx="$5"; dropy="$6"; attachx="$7"; attachy="$8"; maxbytes="$9"; roots="${10}"',
  'export DISPLAY="$display"',
  'command -v xdotool >/dev/null 2>&1 || { echo "xdotool 缺失，请先升级实例" >&2; exit 127; }',
  'command -v xclip >/dev/null 2>&1 || { echo "xclip 缺失，请先升级实例" >&2; exit 127; }',
  // 路径/类型/体积校验：全部发生在任何输入之前
  'rp=$(readlink -f -- "$path" 2>/dev/null) || { echo "path_not_found" >&2; exit 11; }',
  'root_ok=0',
  'IFS=":" read -r -a root_list <<EOF',
  '$roots',
  'EOF',
  'for r in "${root_list[@]}"; do',
  '  [ -n "$r" ] || continue',
  '  case "$rp" in "$r"/*) root_ok=1; break;; esac',
  'done',
  '[ "$root_ok" = "1" ] || { echo "path_not_allowed" >&2; exit 12; }',
  '[ -f "$rp" ] || { echo "not_regular_file" >&2; exit 13; }',
  'size=$(stat -c %s -- "$rp") || { echo "stat_failed" >&2; exit 13; }',
  '[ "$size" -le "$maxbytes" ] || { echo "file_too_large" >&2; exit 14; }',
  'case "${rp##*.}" in mp4|MP4|mov|MOV|m4v|M4V) ;; *) echo "unsupported_video_extension" >&2; exit 15;; esac',
  'printf "SIZE\\t%s\\n" "$size"',
  'printf "PATH\\t%s\\n" "$rp"',
  // 记住指针位置，结束后还原，避免把用户的鼠标留在聊天区
  'eval "$(xdotool getmouselocation --shell 2>/dev/null | grep -E \'^(X|Y)=[0-9]+$\')" 2>/dev/null || { X=0; Y=0; }',
  'ox=${X:-0}; oy=${Y:-0}',
  'restore_pointer() { xdotool mousemove "$ox" "$oy" 2>/dev/null || true; }',
  'xdotool windowactivate --sync "$win" 2>/dev/null || xdotool windowfocus "$win" 2>/dev/null || { echo "wechat_not_focused" >&2; exit 4; }',
  'sleep 0.15',
  'if [ "$mech" = "clipboard" ]; then',
  '  printf "file://%s" "$rp" | xclip -selection clipboard -t text/uri-list',
  '  sleep 0.15',
  '  xdotool key --clearmodifiers ctrl+v',
  '  sleep 0.4',
  '  xdotool key --clearmodifiers Return',
  '  echo "STAGE\tpaste_dispatched"',
  '  exit 0',
  'fi',
  'if [ "$mech" = "drag" ]; then',
  '  command -v python3 >/dev/null 2>&1 || { echo "python3 缺失，请先升级实例" >&2; exit 2; }',
  '  [ -x /woc/woc-drag-source.py ] || { echo "拖放源缺失，请先升级实例" >&2; exit 2; }',
  '  python3 /woc/woc-drag-source.py "$rp" >/dev/null 2>&1 &',
  '  dpid=$!',
  '  trap \'xdotool mouseup 1 2>/dev/null || true; kill "$dpid" 2>/dev/null || true; restore_pointer\' EXIT',
  '  wid=""; i=0',
  '  while [ $i -lt 30 ]; do',
  '    wid=$(xdotool search --onlyvisible --class \'woc-drag-source\' 2>/dev/null | head -n1 || true)',
  '    [ -n "$wid" ] || wid=$(xdotool search --onlyvisible --name \'woc-drag-source\' 2>/dev/null | head -n1 || true)',
  '    [ -n "$wid" ] && break',
  '    sleep 0.1; i=$((i+1))',
  '  done',
  '  [ -n "$wid" ] || { echo "drag_source_not_found" >&2; exit 41; }',
  '  xdotool windowmove "$wid" 8 8 2>/dev/null || true',
  '  xdotool windowsize "$wid" 96 96 2>/dev/null || true',
  '  sleep 0.1',
  '  eval "$(xdotool getwindowgeometry --shell "$wid" 2>/dev/null | grep -E \'^(X|Y|WIDTH|HEIGHT)=[0-9]+$\')"',
  '  if [ "${WIDTH:-0}" -gt 200 ] || [ "${HEIGHT:-0}" -gt 200 ]; then echo "drag_source_too_large ${WIDTH}x${HEIGHT}" >&2; exit 42; fi',
  '  cx=$((X + WIDTH / 2)); cy=$((Y + HEIGHT / 2))',
  '  xdotool mousemove "$cx" "$cy"; sleep 0.08',
  '  xdotool mousedown 1',
  '  i=0',
  '  while [ $i -lt 15 ]; do',
  '    i=$((i+1))',
  '    tx=$((cx + (dropx - cx) * i / 15)); ty=$((cy + (dropy - cy) * i / 15))',
  '    xdotool mousemove "$tx" "$ty"; sleep 0.02',
  '  done',
  '  xdotool mouseup 1',
  // 拖放源在 drop 或取消后都会退出；退出只能说明拖拽会话结束，不能证明微信接受了文件
  '  i=0; while kill -0 "$dpid" 2>/dev/null && [ $i -lt 30 ]; do sleep 0.1; i=$((i+1)); done',
  '  kill "$dpid" 2>/dev/null || true',
  '  trap - EXIT',
  '  restore_pointer',
  // 微信把拖入的视频先放进输入区（待发送）；必须再按一次回车才会发出
  '  xdotool windowactivate --sync "$win" 2>/dev/null || true',
  '  sleep 0.6',
  '  xdotool key --clearmodifiers Return',
  '  echo "STAGE\tdrag_dispatched"',
  '  exit 0',
  'fi',
  'if [ "$mech" = "dialog" ]; then',
  '  before=$(xdotool search --onlyvisible --name ".*" 2>/dev/null | sort || true)',
  '  xdotool mousemove "$attachx" "$attachy"; sleep 0.05',
  '  xdotool click 1',
  '  dwid=""; i=0',
  '  while [ $i -lt 20 ]; do',
  '    sleep 0.1',
  '    after=$(xdotool search --onlyvisible --name ".*" 2>/dev/null | sort || true)',
  '    dwid=$(comm -13 <(printf "%s\\n" "$before") <(printf "%s\\n" "$after") 2>/dev/null | tail -n1 || true)',
  '    [ -n "$dwid" ] && break',
  '    i=$((i+1))',
  '  done',
  '  [ -n "$dwid" ] || { echo "attach_dialog_not_opened" >&2; exit 31; }',
  '  eval "$(xdotool getwindowgeometry --shell "$dwid" 2>/dev/null | grep -E \'^(WIDTH|HEIGHT)=[0-9]+$\')"',
  '  if [ "${WIDTH:-0}" -lt 300 ] || [ "${HEIGHT:-0}" -lt 200 ]; then echo "attachment_dialog_too_small" >&2; exit 31; fi',
  '  xdotool windowactivate --sync "$dwid" 2>/dev/null || xdotool windowfocus "$dwid" 2>/dev/null || true',
  '  sleep 0.15',
  '  printf "%s" "$rp" | xclip -selection clipboard',
  '  sleep 0.1',
  '  xdotool key --clearmodifiers ctrl+a',
  '  xdotool key --clearmodifiers ctrl+v',
  '  sleep 0.2',
  '  xdotool key --clearmodifiers Return',
  '  i=0',
  '  while [ $i -lt 30 ]; do',
  '    if ! xdotool search --onlyvisible --name ".*" 2>/dev/null | grep -qx "$dwid"; then',
  '      restore_pointer',
  '      echo "STAGE\tdialog_closed"',
  '      exit 0',
  '    fi',
  '    sleep 0.15; i=$((i+1))',
  '  done',
  '  restore_pointer',
  '  echo "dialog_still_open_after_return" >&2',
  '  exit 33',
  'fi',
  'echo "unknown_mechanism" >&2; exit 16',
].join('\n');

export type FileKind = 'video' | 'file';

export interface FileProbeOptions {
  path: string;
  allowedRoots: string[];
  maxBytes: number;
  kind: FileKind;
}

export interface FileProbeResult {
  resolvedPath: string;
  name: string;
  sizeBytes: number;
  sha256: string;
  codec: string;
  format: string;
  durationSec: number | null;
}

const FILE_PROBE_SCRIPT = [
  'set -eu',
  'path="$1"; roots="$2"; maxbytes="$3"; kind="$4"',
  'command -v ffprobe >/dev/null 2>&1 || { echo "ffprobe 缺失，请先升级实例" >&2; exit 127; }',
  'rp=$(readlink -f -- "$path" 2>/dev/null) || { echo "path_not_found" >&2; exit 11; }',
  'root_ok=0',
  'IFS=":" read -r -a root_list <<EOF',
  '$roots',
  'EOF',
  'for r in "${root_list[@]}"; do',
  '  [ -n "$r" ] || continue',
  '  case "$rp" in "$r"/*) root_ok=1; break;; esac',
  'done',
  '[ "$root_ok" = "1" ] || { echo "path_not_allowed" >&2; exit 12; }',
  '[ -f "$rp" ] || { echo "not_regular_file" >&2; exit 13; }',
  'size=$(stat -c %s -- "$rp") || { echo "stat_failed" >&2; exit 13; }',
  '[ "$size" -le "$maxbytes" ] || { echo "file_too_large" >&2; exit 14; }',
  'codec=""; format=""; duration=""',
  'if [ "$kind" = "video" ]; then',
  '  case "${rp##*.}" in mp4|MP4|mov|MOV|m4v|M4V) ;; *) echo "unsupported_video_extension" >&2; exit 15;; esac',
  '  codec=$(ffprobe -v error -select_streams v:0 -show_entries stream=codec_name -of default=nw=1:nk=1 -- "$rp" 2>/dev/null | head -n1 || true)',
  '  [ -n "$codec" ] || { echo "no_video_stream" >&2; exit 51; }',
  '  format=$(ffprobe -v error -show_entries format=format_name -of default=nw=1:nk=1 -- "$rp" 2>/dev/null | head -n1 || true)',
  '  duration=$(ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 -- "$rp" 2>/dev/null | head -n1 || true)',
  'fi',
  'sha=$(sha256sum -- "$rp" | cut -d" " -f1)',
  'name=$(basename -- "$rp")',
  'printf "NAME\t%s\n" "$name"',
  'printf "SIZE\t%s\n" "$size"',
  'printf "SHA\t%s\n" "$sha"',
  'printf "CODEC\t%s\n" "$codec"',
  'printf "FORMAT\t%s\n" "$format"',
  'printf "DURATION\t%s\n" "${duration:-N/A}"',
  'printf "PATH\t%s\n" "$rp"',
].join('\n');

const FILE_PROBE_EXIT_MAP: Record<number, [string, 'no' | 'unknown']> = {
  11: ['video_path_not_found', 'no'],
  12: ['video_path_not_allowed', 'no'],
  13: ['video_not_regular_file', 'no'],
  14: ['video_too_large', 'no'],
  15: ['unsupported_video_extension', 'no'],
  51: ['unsupported_video_content', 'no'],
  127: ['video_tools_missing', 'no'],
  124: ['video_probe_timeout', 'unknown'],
  137: ['video_probe_timeout', 'unknown'],
};

// 校验实例内的文件并取元数据（视频额外跑 ffprobe），供 woc_prepare_file 使用。
export async function probeFileInInstance(inst: Instance, opts: FileProbeOptions): Promise<FileProbeResult> {
  const res = await execInputScript(
    inst,
    FILE_PROBE_SCRIPT,
    ['woc-probe-file', opts.path, opts.allowedRoots.join(':'), String(opts.maxBytes), opts.kind],
    30,
  );
  const lines = res.stdout.split(/\r?\n/);
  const pick = (key: string) => lines.find((l) => l.startsWith(`${key}\t`))?.split('\t')[1];
  if (res.exitCode !== 0) {
    const [code, dispatched] = FILE_PROBE_EXIT_MAP[res.exitCode] ?? ['file_probe_failed', 'unknown'];
    const detail = (res.stderr || res.stdout || `退出码 ${res.exitCode}`).trim().slice(0, 300);
    throw new VideoSendError(code, dispatched, detail);
  }
  const size = Number(pick('SIZE'));
  const durationRaw = pick('DURATION');
  return {
    resolvedPath: pick('PATH') || opts.path,
    name: pick('NAME') || opts.path.split('/').pop() || 'video',
    sizeBytes: Number.isFinite(size) ? size : 0,
    sha256: pick('SHA') || '',
    codec: pick('CODEC') || '',
    format: pick('FORMAT') || '',
    durationSec: durationRaw && durationRaw !== 'N/A' && Number.isFinite(Number(durationRaw)) ? Number(durationRaw) : null,
  };
}

const VIDEO_SEND_EXIT_MAP: Record<number, [string, 'no' | 'unknown']> = {
  2: ['video_tools_missing', 'no'],
  4: ['wechat_not_focused', 'no'],
  11: ['video_path_not_found', 'no'],
  12: ['video_path_not_allowed', 'no'],
  13: ['video_not_regular_file', 'no'],
  14: ['video_too_large', 'no'],
  15: ['unsupported_video_extension', 'no'],
  16: ['unknown_mechanism', 'no'],
  31: ['attach_dialog_not_opened', 'no'],
  33: ['dialog_rejected_path', 'unknown'],
  41: ['drag_source_not_found', 'no'],
  124: ['video_send_timeout', 'unknown'],
  137: ['video_send_timeout', 'unknown'],
  127: ['video_tools_missing', 'no'],
};

// 发送视频：路径校验 → 按 mechanism 派发（drag / dialog / clipboard）→ 还原指针。
// 三种机制都只能确认「输入已派发」，无法确认微信真的上传/发送成功。
export async function sendVideoInInstance(inst: Instance, opts: VideoSendOptions): Promise<VideoSendResult> {
  if (!/^:[0-9]+(\.[0-9]+)?$/.test(opts.display)) {
    throw new Error('实例 DISPLAY 名称非法');
  }
  const res = await execInputScript(
    inst,
    VIDEO_SEND_SCRIPT,
    [
      'woc-send-video',
      opts.path,
      opts.mechanism,
      opts.display,
      opts.winId,
      String(Math.round(opts.dropX)),
      String(Math.round(opts.dropY)),
      String(Math.round(opts.attachX)),
      String(Math.round(opts.attachY)),
      String(opts.maxBytes),
      opts.allowedRoots.join(':'),
    ],
    28,
  );
  const lines = res.stdout.split(/\r?\n/);
  const sizeLine = lines.find((l) => l.startsWith('SIZE\t'));
  const pathLine = lines.find((l) => l.startsWith('PATH\t'));
  const stageLine = lines.find((l) => l.startsWith('STAGE\t'));
  const sizeBytes = sizeLine ? Number(sizeLine.split('\t')[1]) : 0;
  const resolvedPath = pathLine ? pathLine.split('\t')[1] : opts.path;
  if (res.exitCode === 0 && stageLine) {
    return { mechanism: opts.mechanism, stage: stageLine.split('\t')[1], sizeBytes, resolvedPath };
  }
  const [code, dispatched] = VIDEO_SEND_EXIT_MAP[res.exitCode] ?? ['video_send_failed', 'unknown'];
  const detail = (res.stderr || res.stdout || `退出码 ${res.exitCode}`).trim().slice(0, 300);
  throw new VideoSendError(code, dispatched, detail);
}

// 检测坐标是否落入微信主窗口右下角「发送(S)」按钮防误触区（防止经 woc_click 绕过草稿确认链路）。
export function isInSendButtonZone(x: number, y: number, win: WechatWindowRect | null): boolean {  if (!win) return false;
  return (
    x >= win.x + win.width - 160 &&
    x <= win.x + win.width &&
    y >= win.y + win.height - 72 &&
    y <= win.y + win.height
  );
}

// ---------- 微信 4.1.1.8 原生 1:1 标题栏 + 原生 1:1 输入区灰度指纹（零落盘、单帧原子采集） ----------
export const HEADER_INK_DELTA = 20;
// 实测 1836x884「文件传输助手」(6 汉字)在 280x44 原生标题区占 721 px (|px-bg|>=20)；
// 2 汉字约 240 px，取 75 px 作为防空白下限，兼顾细笔画短名且稳定拦截空白标题栏。
export const MIN_HEADER_INK_PIXELS = 75;
// 输入区按原生 1:1 逐像素比对，确认时最多 3 帧取最小差异（t=0, 350ms, 700ms）消除光标闪烁。
// 实测（微信 Linux 4.1.1.8，1836x884）：同一草稿连拍 15 帧只有光标亮 / 灭两种位图，任意连续 3 帧里两种都出现，
// 所以总有一帧与起草时逐像素一致；而改一个标点只差 12 px、改一个数字差 66 px、删一个汉字差 136 px。
// 因此不留容差：默认 0，差 1 像素即拒绝。确有需要时可用 MCP_EDITOR_MAX_DIFF_PIXELS 放宽。
export const DEFAULT_EDITOR_MAX_DIFF_PIXELS = 0;

export interface SessionFingerprint {
  displayWidth: number;
  displayHeight: number;
  wechatWindow: WechatWindowRect;
  headerRegion: ScreenshotCrop;
  editorRegion: ScreenshotCrop;
  headerGray: Buffer; // native 1:1 grayscale (headerRegion.width * headerRegion.height bytes), strictly in-memory
  editorGray: Buffer; // native 1:1 grayscale (editorRegion.width * editorRegion.height bytes), strictly in-memory
  headerInkPixels: number;
  headerBg: number;
  headerDigest: string; // 32-hex-char SHA-256 of the header bitmap + its size: stable identity of the open chat title
  digest: string; // 16-hex-char SHA-256 summary for metadata/logging
}

// 会话标题栏身份摘要：只取标题位图与其尺寸，同一会话多次采集恒定，可跨调用比对。
export function computeHeaderDigest(headerGray: Buffer, width: number, height: number): string {
  return createHash('sha256').update(headerGray).update(`|${width}x${height}`).digest('hex').slice(0, 32);
}

export interface HeaderCheckMetrics {
  match: boolean;
  diffPixels: number;
  totalPixels: number;
  meanAbsDiff: number;
}

export interface EditorCheckMetrics {
  enforced: boolean;
  match: boolean;
  diffPixels: number;
  changedPixels20: number;
  totalPixels: number;
  meanAbsDiff: number;
  changedPixelRatio: number;
  maxDiffPixels: number | null;
}

export interface FingerprintComparison {
  match: boolean;
  reason?: 'window_geometry_mismatch' | 'session_fingerprint_mismatch' | 'editor_fingerprint_mismatch';
  detail?: string;
  headerCheck: HeaderCheckMetrics;
  editorCheck: EditorCheckMetrics;
}

// 基于微信 Linux 4.1.13.29 实测布局计算当前会话标题核心裁剪区（1836x884 下为 {x:323,y:44,w:280,h:34}）：
// 会话列表与聊天区分隔线在 x≈322，标题文字实测落在绝对 (330,52)..(410,72)；旧版 4.1.1.8 是 {x:355,y:12}，
// 换版本时需要重新实测——区域对不上会表现为 header_blank 或摘要变化，而不是误发。
export function computeHeaderRegion(
  win: WechatWindowRect,
  displayWidth: number,
  displayHeight: number,
  detectedPaneLeft?: number | null,
): ScreenshotCrop | null {
  if (win.width < 480 || win.height < 300) return null;
  const wide = win.width >= 900;
  // 优先用分隔线检测到的实际边界；检测失败时退回按窗口宽度拟合的折线。
  const sidebarOffset =
    wide && detectedPaneLeft != null && Number.isFinite(detectedPaneLeft)
      ? Math.max(0, Math.round(detectedPaneLeft - win.x))
      : wide
        ? 66 + Math.min(257, Math.max(161, Math.round(win.width * 0.135 + 57)))
        : Math.round(win.width * 0.32);
  const rawX = win.x + sidebarOffset;
  const rawY = win.y + (wide ? 44 : 12);
  const maxRight = Math.min(displayWidth, win.x + win.width - 140);
  const availW = maxRight - rawX;
  if (availW < 80) return null;
  const rawW = Math.min(280, Math.max(120, availW));
  const rawH = wide ? 34 : Math.min(44, Math.max(24, Math.round(win.height * 0.06)));
  if (rawW < 80 || rawH < 16) return null;
  const clamped = clampScreenshotCrop(
    { x: rawX, y: rawY, width: rawW, height: rawH },
    displayWidth,
    displayHeight,
  );
  if (clamped.width < 80 || clamped.height < 16) return null;
  return clamped;
}

// 基于微信 Linux 4.1.13.29 实测布局计算输入编辑区裁剪区（位于工具栏下方、底部「发送(S)」按钮行上方）。
// 左侧从聊天区分隔线 323 开始，避免把会话列表的像素算进来（列表来新消息会变化）。
export function computeEditorRegion(
  win: WechatWindowRect,
  displayWidth: number,
  displayHeight: number,
  detectedPaneLeft?: number | null,
): ScreenshotCrop | null {
  if (win.width < 480 || win.height < 300) return null;
  const wide = win.width >= 900;
  const sidebarOffset =
    wide && detectedPaneLeft != null && Number.isFinite(detectedPaneLeft)
      ? Math.max(0, Math.round(detectedPaneLeft - win.x))
      : wide
        ? 66 + Math.min(257, Math.max(161, Math.round(win.width * 0.135 + 57)))
        : Math.round(win.width * 0.32);
  const rawX = win.x + sidebarOffset;
  const rawY = win.y + win.height - 142;
  const rawW = Math.max(120, Math.min(displayWidth, win.x + win.width - 20) - rawX);
  const rawH = Math.min(82, Math.max(32, win.y + win.height - 60 - rawY));
  if (rawW < 80 || rawH < 16) return null;
  const clamped = clampScreenshotCrop(
    { x: rawX, y: rawY, width: rawW, height: rawH },
    displayWidth,
    displayHeight,
  );
  if (clamped.width < 80 || clamped.height < 16) return null;
  return clamped;
}

// 统计原生 1:1 灰度标题栏中的文字墨迹像素数（以众数为背景灰度，统计 |px - bg| >= 20 的像素）。
export function countHeaderInkPixels(buf: Buffer): { bg: number; inkPixels: number; totalPixels: number } {
  const totalPixels = buf.length;
  if (totalPixels === 0) return { bg: 0, inkPixels: 0, totalPixels: 0 };
  const hist = new Uint32Array(256);
  for (let i = 0; i < totalPixels; i++) hist[buf[i]]++;
  let bg = 0;
  let maxCount = 0;
  for (let v = 0; v < 256; v++) {
    if (hist[v] > maxCount) {
      maxCount = hist[v];
      bg = v;
    }
  }
  let inkPixels = 0;
  for (let i = 0; i < totalPixels; i++) {
    if (Math.abs(buf[i] - bg) >= HEADER_INK_DELTA) inkPixels++;
  }
  return { bg, inkPixels, totalPixels };
}

// 对比草稿期与确认期的会话指纹：
// 1. 窗口/屏幕/裁剪区几何必须完全一致（否则 window_geometry_mismatch）；
// 2. HEADER 原生 1:1 灰度图逐像素精确比对，零容差（diffPixels === 0，差 1 像素即 session_fingerprint_mismatch）；
// 3. EDITOR 原生 1:1 灰度图 diffPixels 比对，默认上限 DEFAULT_EDITOR_MAX_DIFF_PIXELS=0（配合确认时最多 3 帧早退采样消除光标闪烁）；显式传入 null 可退回仅诊断模式。
export function compareSessionFingerprints(
  draft: SessionFingerprint,
  live: SessionFingerprint,
  opts: { editorMaxDiffPixels?: number | null } = {},
): FingerprintComparison {
  const maxEditorDiff =
    opts.editorMaxDiffPixels === undefined ? DEFAULT_EDITOR_MAX_DIFF_PIXELS : opts.editorMaxDiffPixels;
  const failHeader: HeaderCheckMetrics = { match: false, diffPixels: -1, totalPixels: draft.headerGray.length, meanAbsDiff: 255 };
  const failEditor: EditorCheckMetrics = {
    enforced: maxEditorDiff !== null,
    match: maxEditorDiff === null,
    diffPixels: -1,
    changedPixels20: -1,
    totalPixels: draft.editorGray.length,
    meanAbsDiff: 255,
    changedPixelRatio: 1,
    maxDiffPixels: maxEditorDiff,
  };

  if (
    draft.displayWidth !== live.displayWidth ||
    draft.displayHeight !== live.displayHeight ||
    draft.wechatWindow.id !== live.wechatWindow.id ||
    draft.wechatWindow.x !== live.wechatWindow.x ||
    draft.wechatWindow.y !== live.wechatWindow.y ||
    draft.wechatWindow.width !== live.wechatWindow.width ||
    draft.wechatWindow.height !== live.wechatWindow.height ||
    draft.wechatWindow.title !== live.wechatWindow.title ||
    draft.headerRegion.x !== live.headerRegion.x ||
    draft.headerRegion.y !== live.headerRegion.y ||
    draft.headerRegion.width !== live.headerRegion.width ||
    draft.headerRegion.height !== live.headerRegion.height ||
    draft.editorRegion.x !== live.editorRegion.x ||
    draft.editorRegion.y !== live.editorRegion.y ||
    draft.editorRegion.width !== live.editorRegion.width ||
    draft.editorRegion.height !== live.editorRegion.height
  ) {
    return {
      match: false,
      reason: 'window_geometry_mismatch',
      detail: '显示分辨率或微信主窗口几何信息已发生变化',
      headerCheck: failHeader,
      editorCheck: failEditor,
    };
  }

  // Exact pixel-by-pixel HEADER comparison (zero tolerance: diffPixels === 0).
  const expectedHeaderLen = draft.headerRegion.width * draft.headerRegion.height;
  let headerCheck: HeaderCheckMetrics;
  if (draft.headerGray.length !== expectedHeaderLen || live.headerGray.length !== expectedHeaderLen) {
    headerCheck = { match: false, diffPixels: expectedHeaderLen, totalPixels: expectedHeaderLen, meanAbsDiff: 255 };
  } else {
    let diffPixels = 0;
    let absSum = 0;
    for (let i = 0; i < expectedHeaderLen; i++) {
      const d = Math.abs(draft.headerGray[i] - live.headerGray[i]);
      if (d !== 0) diffPixels++;
      absSum += d;
    }
    headerCheck = {
      match: diffPixels === 0,
      diffPixels,
      totalPixels: expectedHeaderLen,
      meanAbsDiff: Number((absSum / expectedHeaderLen).toFixed(4)),
    };
  }

  // Decoupled EDITOR comparison (diagnostic-only when maxEditorDiff === null).
  const expectedEditorLen = draft.editorRegion.width * draft.editorRegion.height;
  let editorCheck: EditorCheckMetrics;
  if (draft.editorGray.length !== expectedEditorLen || live.editorGray.length !== expectedEditorLen) {
    editorCheck = {
      enforced: maxEditorDiff !== null,
      match: maxEditorDiff === null,
      diffPixels: expectedEditorLen,
      changedPixels20: expectedEditorLen,
      totalPixels: expectedEditorLen,
      meanAbsDiff: 255,
      changedPixelRatio: 1,
      maxDiffPixels: maxEditorDiff,
    };
  } else {
    let diffPixels = 0;
    let changedPixels20 = 0;
    let absSum = 0;
    for (let i = 0; i < expectedEditorLen; i++) {
      const d = Math.abs(draft.editorGray[i] - live.editorGray[i]);
      if (d !== 0) diffPixels++;
      if (d >= HEADER_INK_DELTA) changedPixels20++;
      absSum += d;
    }
    const meanAbsDiff = Number((absSum / expectedEditorLen).toFixed(4));
    const changedPixelRatio = Number((changedPixels20 / expectedEditorLen).toFixed(4));
    const enforced = maxEditorDiff !== null;
    const match = !enforced || diffPixels <= maxEditorDiff;
    editorCheck = {
      enforced,
      match,
      diffPixels,
      changedPixels20,
      totalPixels: expectedEditorLen,
      meanAbsDiff,
      changedPixelRatio,
      maxDiffPixels: maxEditorDiff,
    };
  }

  if (!headerCheck.match) {
    return {
      match: false,
      reason: 'session_fingerprint_mismatch',
      detail: `会话标题栏原生 1:1 像素发生变化（diff_pixels=${headerCheck.diffPixels}/${headerCheck.totalPixels}）`,
      headerCheck,
      editorCheck,
    };
  }
  if (editorCheck.enforced && !editorCheck.match) {
    return {
      match: false,
      reason: 'editor_fingerprint_mismatch',
      detail: `输入编辑区像素变化超出阈值（diff_pixels=${editorCheck.diffPixels} > ${editorCheck.maxDiffPixels}）`,
      headerCheck,
      editorCheck,
    };
  }
  return { match: true, headerCheck, editorCheck };
}

// 单帧原子采集：关闭鼠标绘制（-draw_mouse 0），单次 ffmpeg x11grab 切出原生 1:1 的 header (hw x hh) 与
// editor (ew x eh)，都不缩放；两块右侧补黑到同宽 pw 后纵向拼接为 pw x (hh + eh) 原始灰度流。
export const FINGERPRINT_FILTER_GRAPH =
  '[0:v]split=2[h][e];[h]crop=${hw}:${hh}:${hx}:${hy},format=gray,pad=${pw}:${hh}:0:0:black[hs];' +
  '[e]crop=${ew}:${eh}:${ex}:${ey},format=gray,pad=${pw}:${eh}:0:0:black[es];[hs][es]vstack=inputs=2[out]';

const FINGERPRINT_CAPTURE_SCRIPT = [
  'set -eu',
  'display="$1"; sw="$2"; sh="$3"; hx="$4"; hy="$5"; hw="$6"; hh="$7"; ex="$8"; ey="$9"; ew="${10}"; eh="${11}"; pw="${12}"',
  'export DISPLAY="$display"',
  'command -v ffmpeg >/dev/null 2>&1 || { echo "实例镜像里没有 ffmpeg，请先升级实例" >&2; exit 127; }',
  `fc="${FINGERPRINT_FILTER_GRAPH}"`,
  'exec ffmpeg -loglevel error -draw_mouse 0 -f x11grab -video_size "${sw}x${sh}" -i "${display}+0,0" -vframes 1 -filter_complex "$fc" -map "[out]" -f rawvideo -pix_fmt gray -',
].join('\n');

const PANE_STRIP_SCRIPT = [
  'set -eu',
  'display="$1"; w="$2"; h="$3"; x="$4"; y="$5"',
  'export DISPLAY="$display"',
  'command -v ffmpeg >/dev/null 2>&1 || { echo "实例镜像里没有 ffmpeg，请先升级实例" >&2; exit 127; }',
  'exec ffmpeg -loglevel error -draw_mouse 0 -f x11grab -video_size "${w}x${h}" -i "${display}+${x},${y}" -vframes 1 -f rawvideo -pix_fmt gray -',
].join('\n');

export interface PaneEdgeDetection {
  x: number;
  confidence: number;
}

// 找会话列表与聊天区之间的竖边界：统计每一列「左右相邻像素差 >= 8」在整条高度上的覆盖率。
// 分隔线（和它旁边的滚动条）贯穿全部行，聊天里的图片/卡片边通常只覆盖局部行。
// 将覆盖率 >= 95% 的相邻列合并成簇，取离「按宽度估算的位置」最近的一簇的右边缘，避免选中滚动条。
export function detectPaneFromStrip(
  gray: Buffer,
  width: number,
  height: number,
  x0: number,
  expectedX?: number,
): PaneEdgeDetection | null {
  if (width < 8 || height < 20 || gray.length !== width * height) return null;
  const scores = new Float64Array(width);
  for (let c = 2; c < width - 2; c++) {
    let hits = 0;
    for (let r = 0; r < height; r++) {
      const i = r * width + c;
      const edge = Math.abs(gray[i] - gray[i - 1]) + Math.abs(gray[i + 1] - gray[i]);
      if (edge >= 8) hits++;
    }
    scores[c] = hits / height;
  }

  const clusters: Array<{ start: number; end: number; score: number }> = [];
  let cur: { start: number; end: number; score: number } | null = null;
  for (let c = 2; c < width - 2; c++) {
    if (scores[c] >= 0.95) {
      if (cur && c - cur.end <= 8) {
        cur.end = c;
        cur.score = Math.max(cur.score, scores[c]);
      } else {
        if (cur) clusters.push(cur);
        cur = { start: c, end: c, score: scores[c] };
      }
    }
  }
  if (cur) clusters.push(cur);
  if (clusters.length === 0) return null;

  let chosen = clusters[0];
  if (expectedX !== undefined && Number.isFinite(expectedX)) {
    let bestDist = Infinity;
    for (const cl of clusters) {
      const center = x0 + (cl.start + cl.end) / 2;
      const dist = Math.abs(center - expectedX);
      if (dist < bestDist) {
        bestDist = dist;
        chosen = cl;
      }
    }
    // A dragged sidebar can be far from the layout estimate. Only accept a distant
    // boundary when it is the sole full-height edge in the detection strip.
    if (bestDist > 120 && clusters.length !== 1) return null;
  } else {
    for (const cl of clusters) if (cl.score > chosen.score) chosen = cl;
  }
  return { x: x0 + chosen.end, confidence: Number(chosen.score.toFixed(3)) };
}

async function detectChatPaneLeft(inst: Instance, winInfo: WechatWindowInfo): Promise<PaneEdgeDetection | null> {
  const win = winInfo.wechatWindow;
  if (!win || win.width < 900) return null;
  const x0 = Math.max(0, win.x + Math.round(win.width * 0.08));
  const x1 = Math.min(winInfo.displayWidth, win.x + Math.round(win.width * 0.55));
  // 取标题栏以下、输入框以上的整段：分隔线在这里贯穿全部行。
  const y0 = Math.max(0, win.y + 80);
  const y1 = Math.min(winInfo.displayHeight, win.y + win.height - 160);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 80 || h < 100) return null;
  const gray = await execCaptureBuffer(
    inst,
    ['bash', '-c', PANE_STRIP_SCRIPT, 'woc-pane', winInfo.display, String(w), String(h), String(x0), String(y0)],
    'abc',
    5000,
    w * h + 4096,
    '分隔线探测',
  ).catch(() => null);
  if (!gray || gray.length !== w * h) return null;
  const expectedRel = 66 + Math.min(257, Math.max(161, Math.round(win.width * 0.135 + 57)));
  const detected = detectPaneFromStrip(gray, w, h, x0, win.x + expectedRel);
  if (!detected) return null;
  const rel = detected.x - win.x;
  if (rel < win.width * 0.12 || rel > win.width * 0.55) return null;
  return detected;
}

export async function captureSessionFingerprint(inst: Instance): Promise<SessionFingerprint> {
  const winInfo = await wechatWindowInfo(inst);
  if (!winInfo.wechatWindow) {
    throw new Error('未找到可见的微信主窗口，无法采集会话指纹');
  }
  if (!/^:[0-9]+(\.[0-9]+)?$/.test(winInfo.display)) {
    throw new Error('实例 DISPLAY 名称非法');
  }

  const captureRegions = async (h: ScreenshotCrop, e: ScreenshotCrop) => {
    const stride = Math.max(h.width, e.width);
    const expectedTotalBytes = stride * (h.height + e.height);
    const combined = await execCaptureBuffer(
      inst,
      [
        'bash',
        '-c',
        FINGERPRINT_CAPTURE_SCRIPT,
        'woc-fingerprint',
        winInfo.display,
        String(winInfo.displayWidth),
        String(winInfo.displayHeight),
        String(h.x),
        String(h.y),
        String(h.width),
        String(h.height),
        String(e.x),
        String(e.y),
        String(e.width),
        String(e.height),
        String(stride),
      ],
      'abc',
      8000,
      expectedTotalBytes + 4096,
    );
    if (combined.length !== expectedTotalBytes) {
      throw new Error(`会话指纹原始字节数异常：期望 ${expectedTotalBytes}，实际 ${combined.length}`);
    }
    return {
      headerGray: extractGrayRows(combined, stride, 0, h.width, h.height),
      editorGray: extractGrayRows(combined, stride, h.height, e.width, e.height),
    };
  };

  // 侧栏被拖宽/窗口缩放后，宽度公式会失效；先找实际分隔线，失败或标题区没墨迹再回退公式。
  const pane = await detectChatPaneLeft(inst, winInfo);
  let headerRegion = computeHeaderRegion(
    winInfo.wechatWindow,
    winInfo.displayWidth,
    winInfo.displayHeight,
    pane?.x ?? null,
  );
  let editorRegion = computeEditorRegion(
    winInfo.wechatWindow,
    winInfo.displayWidth,
    winInfo.displayHeight,
    pane?.x ?? null,
  );
  if (!headerRegion || !editorRegion) {
    throw new Error('微信主窗口尺寸过小或不可见，无法安全定位会话标题栏与输入区');
  }

  let captured = await captureRegions(headerRegion, editorRegion);
  let headerInk = countHeaderInkPixels(captured.headerGray);
  if (pane && headerInk.inkPixels < MIN_HEADER_INK_PIXELS) {
    headerRegion = computeHeaderRegion(winInfo.wechatWindow, winInfo.displayWidth, winInfo.displayHeight, null)!;
    editorRegion = computeEditorRegion(winInfo.wechatWindow, winInfo.displayWidth, winInfo.displayHeight, null)!;
    captured = await captureRegions(headerRegion, editorRegion);
    headerInk = countHeaderInkPixels(captured.headerGray);
  }
  const headerGray = captured.headerGray;
  const editorGray = captured.editorGray;
  const { bg: headerBg, inkPixels: headerInkPixels } = headerInk;
  const headerDigest = computeHeaderDigest(headerGray, headerRegion.width, headerRegion.height);
  const digest = createHash('sha256')
    .update(headerGray)
    .update(editorGray)
    .update(
      `${winInfo.displayWidth}x${winInfo.displayHeight}:${winInfo.wechatWindow.id}:${headerRegion.x},${headerRegion.y},${headerRegion.width}x${headerRegion.height}:${editorRegion.x},${editorRegion.y},${editorRegion.width}x${editorRegion.height}`,
    )
    .digest('hex')
    .slice(0, 16);
  return {
    displayWidth: winInfo.displayWidth,
    displayHeight: winInfo.displayHeight,
    wechatWindow: winInfo.wechatWindow,
    headerRegion,
    editorRegion,
    headerGray,
    editorGray,
    headerInkPixels,
    headerBg,
    headerDigest,
    digest,
  };
}

// 从步长为 stride 的灰度位图里取出从 rowOffset 行开始、左对齐的 width x height 子块。
export function extractGrayRows(buf: Buffer, stride: number, rowOffset: number, width: number, height: number): Buffer {
  if (width > stride || buf.length < stride * (rowOffset + height)) {
    throw new Error('灰度位图尺寸不足，无法切出指纹区域');
  }
  const out = Buffer.allocUnsafe(width * height);
  for (let r = 0; r < height; r++) {
    const start = (rowOffset + r) * stride;
    buf.copy(out, r * width, start, start + width);
  }
  return out;
}

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  let crc = 0xffffffff;
  for (let i = 0; i < body.length; i++) crc = PNG_CRC_TABLE[(crc ^ body[i]) & 0xff] ^ (crc >>> 8);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
  return out;
}

// 把内存里的 8 位灰度位图编码成 PNG（不落盘）：让调用方看到的图和服务端用来比对 / 算摘要的是同一份字节。
export function encodeGrayPng(gray: Buffer, width: number, height: number): Buffer {
  if (width <= 0 || height <= 0 || gray.length !== width * height) {
    throw new Error('灰度位图尺寸与数据长度不符');
  }
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    gray.copy(raw, y * (width + 1) + 1, y * width, (y + 1) * width);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  return Buffer.concat([PNG_MAGIC, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}


// 「锁定当前会话」：粘贴前先把焦点送进微信主窗口当前会话的输入框，不再依赖用户事先点好光标
// （焦点停在搜索框、消息列表或别的窗口时，Ctrl+V 和回车都会落空）。
// 主窗口 = class wechat、标题「微信」、尺寸像主窗口的最大那个（排除登录框、图片查看、小程序等）。
// 输入框在会话区底部、高度固定：点「窗口底边上方 80px、可见右缘左侧 200px」（避开右下角「发送」按钮），
// 再 Ctrl+End 把光标移到草稿末尾，粘贴内容总是追加在已有草稿之后。鼠标点完放回原处。
// 找不到主窗口或输入框不在屏幕内就报错退出，不盲发。
export const WECHAT_FOCUS_INPUT = [
  'read -r sw sh <<<"$(xdotool getdisplaygeometry)"',
  'best=0; main=""',
  "for c in $(xdotool search --onlyvisible --class '^wechat$' 2>/dev/null); do",
  '  case "$(xdotool getwindowname "$c" 2>/dev/null)" in 微信|Weixin|WeChat) ;; *) continue ;; esac',
  "  eval \"$(xdotool getwindowgeometry --shell \"$c\" | grep -E '^(X|Y|WIDTH|HEIGHT)=-?[0-9]+$')\"",
  '  [ "${WIDTH:-0}" -ge 600 ] && [ "${HEIGHT:-0}" -ge 400 ] || continue',
  '  [ $((WIDTH * HEIGHT)) -gt "$best" ] || continue',
  '  best=$((WIDTH * HEIGHT)); main=$c; mx=$X; my=$Y; mw=$WIDTH; mh=$HEIGHT',
  'done',
  '[ -n "$main" ] || { echo "未找到微信聊天窗口：请确认微信已登录、主窗口未最小化" >&2; exit 3; }',
  'right=$((mx + mw)); [ "$right" -le "$sw" ] || right=$sw',
  'cx=$((right - 200)); cy=$((my + mh - 80))',
  'if [ "$cx" -lt $((mx + 400)) ] || [ "$cy" -lt 0 ] || [ "$cy" -ge "$sh" ]; then',
  '  echo "微信输入框不在可视区域内：请把浏览器窗口放大后再发" >&2; exit 3',
  'fi',
  'eval "$(xdotool getmouselocation --shell | grep -E \'^(X|Y)=[0-9]+$\')"; ox=$X; oy=$Y',
  'xdotool windowactivate --sync "$main" >/dev/null 2>&1 || true',
  RELEASE_MODS,
  // 不用 mousemove --sync：xdotool 3.20160805（Debian bookworm）在指针已停在目标坐标时会空等 500×30ms=15s。
  'xdotool mousemove "$cx" "$cy"',
  'sleep 0.05',
  'xdotool click 1',
  'xdotool key ctrl+End',
  'xdotool mousemove "$ox" "$oy"',
].join('\n');


// ---------- MCP 输入锁 ----------
// 让 MCP 把「校验 + 输入 + 复查」放进同一把实例锁：不可重入、不排队，占用期间别的 MCP 输入请求直接 409
// （宁可让调用方重试，也不让两个自动化请求交错）。真人经面板打字不走这把锁：有人在看桌面时 MCP 的写工具
// 一律以 human_in_control 拒绝，两者不会同时发生。
export class InputBusyError extends Error {
  readonly statusCode = 409;
  constructor() {
    super('该实例正在处理另一个 MCP 输入请求，请稍后再试');
    this.name = 'InputBusyError';
  }
}
const inputBusy = new Set<string>();
export async function withInstanceInputLock<T>(inst: Instance, operation: () => Promise<T>): Promise<T> {
  if (inputBusy.has(inst.id)) throw new InputBusyError();
  inputBusy.add(inst.id);
  try {
    return await operation();
  } finally {
    inputBusy.delete(inst.id);
  }
}

function assertWechatInstance(inst: Instance): void {
  if (instanceAppType(inst) !== 'wechat') {
    throw new InputCommandError('input_precondition_failed', 'no', '该操作只支持微信实例');
  }
}

const SEARCH_WINDOWS = 'xdotool search --onlyvisible --class "^wechat$" 2>/dev/null || true';
const SEARCH_CAPTURE = [
  'set -eu -o pipefail',
  'grab() { ffmpeg -v error -draw_mouse 0 -f x11grab -video_size "$3x$4" -i "$DISPLAY+$1,$2" -frames:v 1 -f image2pipe -vcodec png -; }',
  'geometry() { xwininfo -id "$1" | awk \'/Absolute upper-left X:|Absolute upper-left Y:|Width:|Height:/{print $NF}\' | paste -sd " " -; }',
  `windows() { ${SEARCH_WINDOWS}; }`,
].join('\n');

export interface ChatSearchPopup {
  main: string;
  id: string;
  display: string;
  rect: ScreenshotCrop;
  png: Buffer;
}

export async function searchChatInInstance(inst: Instance, name: string): Promise<ChatSearchPopup | null> {
  assertWechatInstance(inst);
  const info = await wechatWindowInfo(inst);
  const win = info.wechatWindow;
  if (!win || !/^[0-9]+$/.test(win.id) || !/^:[0-9]+(\.[0-9]+)?$/.test(info.display) ||
      win.x < 0 || win.y < 0 || win.x + win.width > info.displayWidth || win.y + win.height > info.displayHeight || win.width < 600 || win.height < 400) {
    throw new InputCommandError('input_precondition_failed', 'no', 'WeChat search layout is not supported');
  }
  const result = await withClipLock(inst.id, async () => {
    cancelClipRestore(inst.id);
    try {
      return await execInputScript(inst, [
        ...X_PRELUDE, SEARCH_CAPTURE,
        'main="$1"; export DISPLAY="$2"; wx="$3"; wy="$4"; ww="$5"; wh="$6"',
        'command -v xwininfo ffmpeg python3 >/dev/null',
        '[ "$(windows)" = "$main" ] && [ "$(xdotool getactivewindow)" = "$main" ] && [ "$(geometry "$main")" = "$wx $wy $ww $wh" ] || exit 4',
        // Require the light-theme Qt search focus outline to appear where the search box was clicked.
        'green() { ffmpeg -v error -draw_mouse 0 -f x11grab -video_size 64x5 -i "$DISPLAY+$((wx+95)),$((wy+42))" -frames:v 1 -f rawvideo -pix_fmt rgb24 - | python3 -c \'import sys; b=sys.stdin.buffer.read(); assert len(b)==960; print(sum(g>r+25 and g>b+15 for r,g,b in zip(b[::3],b[1::3],b[2::3])))\'; }',
        'before=$(green); [ "$before" -lt 40 ] || exit 3',
        CLIP_SAVE,
        '[ "$(windows)" = "$main" ] && [ "$(xdotool getactivewindow)" = "$main" ] && [ "$(geometry "$main")" = "$wx $wy $ww $wh" ] || exit 4',
        'x=$((wx+125)); y=$((wy+57))', ...MOVE_POINTER_LINES,
        'xdotool click 1; sleep .2',
        '[ "$(xdotool getactivewindow)" = "$main" ] && [ "$(green)" -ge 40 ] || exit 10',
        `printf %s "$7" | base64 -d > ${CLIP_DIR}/typed.txt`,
        `xclip -selection clipboard -i ${CLIP_DIR}/typed.txt >/dev/null 2>&1`,
        '[ "$(xdotool getactivewindow)" = "$main" ] && [ "$(green)" -ge 40 ] || exit 10',
        'xdotool key --clearmodifiers ctrl+a ctrl+v',
        'for delay in .4 .4 .4 .4 .4; do',
        ' sleep "$delay"; ids=$(windows | grep -vx "$main" || :)',
        ' if [[ "$ids" =~ ^[0-9]+$ ]]; then sleep .4; printf "%s %s\\n" "$ids" "$(geometry "$ids")"; exit 0; fi',
        'done',
      ].join('\n'), ['woc-chat-search', win.id, info.display, String(win.x), String(win.y), String(win.width), String(win.height), Buffer.from(name).toString('base64')], 10);
    } finally {
      scheduleClipRestore(inst);
    }
  });
  assertInputOk(result, '搜索微信会话');
  const match = /^(\d+) (-?\d+) (-?\d+) (\d+) (\d+)$/.exec(result.stdout.trim());
  if (!match) return null;
  const [, id, a, b, c, d] = match;
  const [x, y, width, height] = [a, b, c, d].map(Number);
  if (x !== win.x + 73 || y !== win.y + 72 || width < 180 || height < 33 ||
      x + width > win.x + win.width || y + height > win.y + win.height) return null;
  const rect = { x, y, width, height };
  const args = [win.id, id, info.display, a, b, c, d];
  const png = await execCaptureBuffer(inst, ['timeout', '-k', '1', '5', 'bash', '-c', `${SEARCH_CAPTURE}\n${SEARCH_POPUP_GUARD}\ngrab "$4" "$5" "$6" "$7"`, 'woc-chat-popup', ...args]);
  return { main: win.id, id, display: info.display, rect, png };
}

const SEARCH_POPUP_GUARD = `export DISPLAY="$3"
[ "$(xdotool getactivewindow)" = "$1" ] && [ "$(windows | grep -vx "$1" || :)" = "$2" ] && [ "$(geometry "$2")" = "$4 $5 $6 $7" ] || exit 4`;

export async function clickChatSearchResult(inst: Instance, popup: ChatSearchPopup, point: { x: number; y: number }): Promise<void> {
  const { x, y, width, height } = popup.rect;
  if (point.x < 48 || point.x >= width || point.y < 0 || point.y >= height) throw new Error('Invalid chat result point');
  const sha = createHash('sha256').update(popup.png).digest('hex');
  const script = [SEARCH_CAPTURE, SEARCH_POPUP_GUARD,
    'live=$(grab "$4" "$5" "$6" "$7" | sha256sum | cut -d" " -f1); [ "$live" = "$8" ] || exit 3',
    'x="$9"; y="${10}"', ...MOVE_POINTER_LINES, SEARCH_POPUP_GUARD,
    'xdotool click 1; sleep .35',
    '[ "$(windows)" = "$1" ] && [ "$(xdotool getactivewindow)" = "$1" ] || exit 10',
  ].join('\n');
  assertInputOk(await execInputScript(inst, script, ['woc-chat-select', popup.main, popup.id, popup.display,
    String(x), String(y), String(width), String(height), sha, String(x + point.x), String(y + point.y)], 7), '打开微信会话');
}

export async function dismissChatSearch(inst: Instance, popup: ChatSearchPopup): Promise<void> {
  const { x, y, width, height } = popup.rect;
  await execInputScript(inst, `${SEARCH_CAPTURE}\n${SEARCH_POPUP_GUARD}\nxdotool key Escape`,
    ['woc-chat-dismiss', popup.main, popup.id, popup.display, String(x), String(y), String(width), String(height)], 3);
}

// 起草：把焦点送进微信当前会话的输入框、清空残留、粘贴文字。绝不按回车。
// 与面板打字一样借用容器剪贴板，粘完由 scheduleClipRestore 归还用户原来复制的内容。
export const DRAFT_PASTE_KILL_AFTER_SEC = 12;
export const DRAFT_PASTE_SCRIPT = [
  ...X_PRELUDE,
  CLIP_SAVE,
  `printf %s "$1" | base64 -d > ${CLIP_DIR}/typed.txt`,
  `xclip -selection clipboard -i ${CLIP_DIR}/typed.txt >/dev/null 2>&1`,
  WECHAT_FOCUS_INPUT,
  xdoKey('ctrl+a'),
  'sleep 0.05',
  xdoKey('BackSpace'),
  'sleep 0.05',
  xdoKey('ctrl+v'),
].join('\n');

export async function pasteDraftInInstance(inst: Instance, text: string): Promise<void> {
  assertWechatInstance(inst);
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  await withClipLock(inst.id, async () => {
    cancelClipRestore(inst.id);
    try {
      assertInputOk(
        await execInputScript(inst, DRAFT_PASTE_SCRIPT, ['woc-draft', b64], DRAFT_PASTE_KILL_AFTER_SEC),
        '粘贴草稿',
      );
    } finally {
      scheduleClipRestore(inst);
    }
  });
}

// 清空微信当前会话输入框（聚焦输入框后 ctrl+a + BackSpace，绝不按回车）。
export const CLEAR_INPUT_SCRIPT = [...X_PRELUDE, WECHAT_FOCUS_INPUT, xdoKey('ctrl+a'), 'sleep 0.05', xdoKey('BackSpace')].join('\n');
export async function clearInputInInstance(inst: Instance): Promise<void> {
  assertWechatInstance(inst);
  assertInputOk(await execInputScript(inst, CLEAR_INPUT_SCRIPT, [], INPUT_KILL_AFTER_SEC), '清空输入框');
}

// 起草图片：聚焦微信当前会话输入框并清空残留，再用面板已有的图片粘贴链路写入剪贴板并 Ctrl+V（绝不按回车）。
export async function pasteDraftImageInInstance(inst: Instance, mime: string, content: Buffer): Promise<void> {
  assertWechatInstance(inst);
  await clearInputInInstance(inst);
  const largeOk = mime === 'image/png' ? await instanceAcceptsLargePng(inst) : false;
  await pasteImageInInstance(inst, mime, content, largeOk);
}

// 确认发送专用：校验微信主窗口仍是当前活动窗口后只按一次回车。
// 焦点被弹窗 / 其它窗口抢走时以 focus_mismatch 退出，此时确定没有按键发出。
export const SEND_RETURN_SCRIPT = [
  'set -eu',
  'display="${DISPLAY:-}"',
  'if [ -z "$display" ]; then for x in /tmp/.X11-unix/X*; do [ -e "$x" ] || continue; display=":${x##*X}"; break; done; fi',
  'export DISPLAY="${display:-:1}"',
  'command -v xdotool >/dev/null 2>&1 || { echo "xdotool not installed in instance image" >&2; exit 127; }',
  'expected="$1"; check="$2"',
  'if [ "$check" = "1" ]; then',
  '  active="$(xdotool getactivewindow 2>/dev/null || true)"',
  '  if [ "$active" != "$expected" ]; then echo "focus_mismatch active=${active:-none} expected=$expected" >&2; exit 4; fi',
  'fi',
  xdoKey('Return'),
].join('\n');

export async function sendReturnInInstance(
  inst: Instance,
  expectedWindowId: string,
  opts: { focusCheck?: boolean } = {},
): Promise<void> {
  assertWechatInstance(inst);
  if (!/^[0-9]{1,20}$/.test(expectedWindowId)) throw new InputCommandError('input_precondition_failed', 'no', '微信主窗口 ID 非法');
  const res = await execInputScript(
    inst,
    SEND_RETURN_SCRIPT,
    ['woc-send-return', expectedWindowId, opts.focusCheck === false ? '0' : '1'],
    5,
  );
  assertInputOk(res, '发送回车');
}

// ---------- 微信明文视频列表与关键帧查看（只读、零解密、零临时文件） ----------
// 微信 Linux 4.1.x 的 /config/xwechat_files/<account>/msg/video/YYYY-MM/ 下 .mp4 与封面 .jpg 均为明文；
// 不读取数据库也不暴露真实 wxid 目录名，仅以不透明 video_id（YYYY-MM/<stem> 或 <idx>/YYYY-MM/<stem>）标识。
export const DEFAULT_VIDEO_LIST_LIMIT = 20;
export const MAX_VIDEO_LIST_LIMIT = 100;
export const MAX_VIDEO_FRAMES = 8;
export const MIN_VIDEO_MAX_WIDTH = 320;
export const MAX_VIDEO_MAX_WIDTH = 1920;
export const DEFAULT_VIDEO_MAX_WIDTH = 1024;
export const MAX_VIDEO_INSPECT_BYTES = 8 * 1024 * 1024; // 8 MiB 总图片返回上限（R3）
export const VIDEO_EXEC_TIMEOUT_SEC = 10;

const VIDEO_STDOUT_MAX_BYTES = 12 * 1024 * 1024; // base64 编码开销 ~1.33x，留足余量后按原始字节严控 8 MiB
const VIDEO_STEM_RE = /^[0-9a-fA-F]{16,64}$/;
const VIDEO_YM_RE = /^\d{4}-\d{2}$/;
export const WECHAT_VIDEO_ID_RE = /^(?:([0-9]{1,2})\/)?(\d{4}-\d{2})\/([0-9a-fA-F]{16,64})$/;
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

export interface WechatVideoItem {
  videoId: string;
  status: 'downloaded' | 'thumbnail_only';
  sizeBytes: number;
  hasThumbnail: boolean;
  modifiedAt: string;
}

export interface WechatVideoFrame {
  timestampSec: number;
  jpeg: Buffer;
}

export interface WechatVideoInspectOptions {
  videoId?: string;
  frames?: number;
  maxWidth?: number;
}

export interface WechatVideoInspectResult {
  videoId: string;
  videoStatus: 'original' | 'thumbnail_only';
  durationSec: number | null;
  width: number | null;
  height: number | null;
  sizeBytes: number;
  modifiedAt: string;
  frames: WechatVideoFrame[];
  totalImageBytes: number;
  truncatedFrames: boolean;
  durationMs: number;
}

export class VideoInspectError extends Error {
  readonly code: 'invalid_video_id' | 'video_not_found' | 'video_image_too_large' | 'ffmpeg_missing' | 'video_extract_failed';

  constructor(code: VideoInspectError['code'], message: string) {
    super(message);
    this.name = 'VideoInspectError';
    this.code = code;
  }
}

export function parseWechatVideoId(videoId: string): { accountIndex: number; ym: string; stem: string } {
  const s = (videoId ?? '').trim();
  const m = WECHAT_VIDEO_ID_RE.exec(s);
  if (!m) {
    throw new VideoInspectError(
      'invalid_video_id',
      'video_id 格式非法（应为 YYYY-MM/<hash> 或 <idx>/YYYY-MM/<hash>，禁止路径穿越）',
    );
  }
  const accountIndex = m[1] !== undefined ? Number(m[1]) : 0;
  return { accountIndex, ym: m[2], stem: m[3] };
}

export function parseWechatVideoList(raw: string, limit = DEFAULT_VIDEO_LIST_LIMIT): WechatVideoItem[] {
  const capped = Math.max(1, Math.min(Math.floor(limit), MAX_VIDEO_LIST_LIMIT));
  let accountCount = 1;
  type Entry = {
    acctIdx: number;
    ym: string;
    stem: string;
    hasMp4: boolean;
    mp4Size: number;
    hasThumb: boolean;
    maxMtime: number;
  };
  const map = new Map<string, Entry>();

  for (const line of raw.split('\n')) {
    const trimmed = line.trimEnd();
    if (!trimmed) continue;
    const parts = trimmed.split('\t');
    if (parts[0] === 'ACCOUNTS' && parts.length >= 2) {
      const n = Number(parts[1]);
      if (Number.isInteger(n) && n > 0) accountCount = n;
      continue;
    }
    if (parts[0] !== 'FILE' || parts.length < 6) continue;
    const acctIdx = Number(parts[1]);
    const ym = parts[2];
    const base = parts[3];
    const size = Number(parts[4]) || 0;
    const mtime = Number(parts[5]) || 0;
    if (!Number.isInteger(acctIdx) || acctIdx < 0 || !VIDEO_YM_RE.test(ym) || size <= 0) continue;

    let stem = '';
    let kind: 'mp4' | 'thumb' | null = null;
    if (base.endsWith('.mp4')) {
      stem = base.slice(0, -4);
      kind = 'mp4';
    } else if (base.endsWith('_thumb.jpg')) {
      stem = base.slice(0, -10);
      kind = 'thumb';
    } else if (base.endsWith('.jpg')) {
      stem = base.slice(0, -4);
      kind = 'thumb';
    }
    if (!kind || !VIDEO_STEM_RE.test(stem)) continue;

    const key = `${acctIdx}/${ym}/${stem}`;
    let entry = map.get(key);
    if (!entry) {
      entry = { acctIdx, ym, stem, hasMp4: false, mp4Size: 0, hasThumb: false, maxMtime: 0 };
      map.set(key, entry);
    }
    if (kind === 'mp4') {
      entry.hasMp4 = true;
      entry.mp4Size = size;
    } else {
      entry.hasThumb = true;
    }
    if (mtime > entry.maxMtime) entry.maxMtime = mtime;
  }

  return Array.from(map.values())
    .sort((a, b) => b.maxMtime - a.maxMtime || b.ym.localeCompare(a.ym) || a.stem.localeCompare(b.stem))
    .slice(0, capped)
    .map((e) => ({
      videoId: accountCount > 1 ? `${e.acctIdx}/${e.ym}/${e.stem}` : `${e.ym}/${e.stem}`,
      status: e.hasMp4 ? 'downloaded' : 'thumbnail_only',
      sizeBytes: e.mp4Size,
      hasThumbnail: e.hasThumb,
      modifiedAt: e.maxMtime > 0 ? new Date(e.maxMtime * 1000).toISOString() : new Date(0).toISOString(),
    }));
}

export function parseWechatVideoInspect(raw: string, videoId: string, durationMs: number): WechatVideoInspectResult {
  let videoStatus: 'original' | 'thumbnail_only' | null = null;
  let sizeBytes = 0;
  let mtimeSec = 0;
  let durationSec: number | null = null;
  let width: number | null = null;
  let height: number | null = null;
  const frames: WechatVideoFrame[] = [];
  let totalImageBytes = 0;
  let truncatedFrames = false;

  for (const line of raw.split('\n')) {
    const trimmed = line.trimEnd();
    if (!trimmed) continue;
    const parts = trimmed.split('\t');
    if (parts[0] === 'META' && parts.length >= 4) {
      videoStatus = parts[1] === 'original' ? 'original' : 'thumbnail_only';
      sizeBytes = Number(parts[2]) || 0;
      mtimeSec = Number(parts[3]) || 0;
      const d = parts[4] ? Number(parts[4]) : NaN;
      const w = parts[5] ? Number(parts[5]) : NaN;
      const h = parts[6] ? Number(parts[6]) : NaN;
      durationSec = Number.isFinite(d) && d > 0 ? Math.round(d * 100) / 100 : null;
      width = Number.isInteger(w) && w > 0 ? w : null;
      height = Number.isInteger(h) && h > 0 ? h : null;
      continue;
    }
    if (parts[0] === 'FRAME' && parts.length >= 3) {
      const ts = Number(parts[1]);
      const b64 = parts[2].trim();
      if (!b64) continue;
      const buf = Buffer.from(b64, 'base64');
      if (buf.length < 4 || !buf.subarray(0, 3).equals(JPEG_MAGIC)) continue;
      if (totalImageBytes + buf.length > MAX_VIDEO_INSPECT_BYTES) {
        if (frames.length === 0) {
          throw new VideoInspectError(
            'video_image_too_large',
            `视频图像体积（${buf.length} 字节）超出上限（${MAX_VIDEO_INSPECT_BYTES} 字节）`,
          );
        }
        truncatedFrames = true;
        break;
      }
      frames.push({ timestampSec: Number.isFinite(ts) && ts >= 0 ? Math.round(ts * 1000) / 1000 : 0, jpeg: buf });
      totalImageBytes += buf.length;
    }
  }

  if (!videoStatus || frames.length === 0) {
    throw new VideoInspectError('video_extract_failed', '未能从该视频提取到有效关键帧或封面');
  }

  return {
    videoId,
    videoStatus,
    durationSec,
    width,
    height,
    sizeBytes,
    modifiedAt: mtimeSec > 0 ? new Date(mtimeSec * 1000).toISOString() : new Date(0).toISOString(),
    frames,
    totalImageBytes,
    truncatedFrames,
    durationMs,
  };
}

export const WECHAT_LIST_VIDEOS_SCRIPT = [
  'set -eu',
  'export LC_ALL=C',
  'ROOT="${WOC_XWECHAT_ROOT:-/config/xwechat_files}"',
  '[ -d "$ROOT" ] || exit 0',
  'acct_dirs=()',
  'for d in "$ROOT"/*; do',
  '  [ -d "$d/msg/video" ] || continue',
  '  acct_dirs+=("$d/msg/video")',
  'done',
  'n_accts=${#acct_dirs[@]}',
  '[ "$n_accts" -gt 0 ] || exit 0',
  'printf "ACCOUNTS\\t%d\\n" "$n_accts"',
  'idx=0',
  'for vdir in "${acct_dirs[@]}"; do',
  '  for ymdir in "$vdir"/[0-9][0-9][0-9][0-9]-[0-9][0-9]; do',
  '    [ -d "$ymdir" ] || continue',
  '    ym="${ymdir##*/}"',
  '    for f in "$ymdir"/*; do',
  '      [ -f "$f" ] || continue',
  '      base="${f##*/}"',
  '      case "$base" in',
  '        *.mp4|*_thumb.jpg|*.jpg)',
  '          if info=$(stat -c "%s %Y" "$f" 2>/dev/null); then :; else info=$(stat -f "%z %m" "$f" 2>/dev/null || echo "0 0"); fi',
  '          set -- $info',
  '          printf "FILE\\t%d\\t%s\\t%s\\t%s\\t%s\\n" "$idx" "$ym" "$base" "$1" "$2"',
  '          ;;',
  '      esac',
  '    done',
  '  done',
  '  idx=$((idx + 1))',
  'done',
].join('\n');

export const WECHAT_INSPECT_VIDEO_SCRIPT = [
  'set -eu',
  'export LC_ALL=C',
  'acct_idx="$1"; ym="$2"; stem="$3"; req_frames="$4"; max_w="$5"',
  'ROOT="${WOC_XWECHAT_ROOT:-/config/xwechat_files}"',
  '[ -d "$ROOT" ] || { echo "video_not_found" >&2; exit 4; }',
  'acct_dirs=()',
  'for d in "$ROOT"/*; do',
  '  [ -d "$d/msg/video" ] || continue',
  '  acct_dirs+=("$d/msg/video")',
  'done',
  'if [ "$acct_idx" -ge "${#acct_dirs[@]}" ] 2>/dev/null; then echo "video_not_found" >&2; exit 4; fi',
  'vdir="${acct_dirs[$acct_idx]}/${ym}"',
  'mp4="${vdir}/${stem}.mp4"',
  'thumb=""',
  'if [ -f "${vdir}/${stem}.jpg" ] && [ -s "${vdir}/${stem}.jpg" ]; then thumb="${vdir}/${stem}.jpg";',
  'elif [ -f "${vdir}/${stem}_thumb.jpg" ] && [ -s "${vdir}/${stem}_thumb.jpg" ]; then thumb="${vdir}/${stem}_thumb.jpg"; fi',
  'stat_pair() {',
  '  if info=$(stat -c "%s %Y" "$1" 2>/dev/null); then printf "%s" "$info";',
  '  else stat -f "%z %m" "$1" 2>/dev/null || printf "0 0"; fi',
  '}',
  'emit_thumb() {',
  '  [ -n "$thumb" ] || { echo "video_not_found" >&2; exit 4; }',
  '  set -- $(stat_pair "$thumb")',
  '  printf "META\\tthumbnail_only\\t%s\\t%s\\t\\t\\t\\n" "$1" "$2"',
  `  b64="$(head -c ${MAX_VIDEO_INSPECT_BYTES + 1} "$thumb" | base64 | tr -d '\\n')"`,
  '  printf "FRAME\\t0\\t%s\\n" "$b64"',
  '}',
  'if [ -f "$mp4" ] && [ -s "$mp4" ]; then',
  '  command -v ffmpeg >/dev/null 2>&1 || { echo "实例镜像里没有 ffmpeg，请先升级实例" >&2; exit 127; }',
  '  set -- $(stat_pair "$mp4")',
  '  mp4_size="$1"; mp4_mtime="$2"',
  '  probe="$(ffmpeg -hide_banner -i "$mp4" 2>&1 || true)"',
  '  dur="$(printf "%s\\n" "$probe" | awk \'/Duration:/ { if (match($0, /Duration: [0-9]+:[0-9]+:[0-9.]+/)) { s=substr($0, RSTART+10, RLENGTH-10); split(s, a, ":"); printf "%.3f", a[1]*3600 + a[2]*60 + a[3]; exit } }\')"',
  '  dims="$(printf "%s\\n" "$probe" | awk \'/Video:/ { if (match($0, /, [0-9]+x[0-9]+/)) { s=substr($0, RSTART+2, RLENGTH-2); split(s, a, "x"); print a[1], a[2]; exit } }\')"',
  '  vw=""; vh=""',
  '  if [ -n "$dims" ]; then set -- $dims; vw="$1"; vh="$2"; fi',
  '  timestamps="$(awk -v dur="${dur:-0}" -v req="${req_frames:-0}" \'BEGIN {',
  '    d = dur + 0; r = int(req + 0);',
  '    if (r > 0) { cnt = r; if (cnt > 8) cnt = 8; }',
  '    else if (d <= 5.0) cnt = 4;',
  '    else if (d <= 15.0) cnt = 5;',
  '    else cnt = 6;',
  '    if (d <= 0.4 || cnt == 1) { printf "%.3f\\n", (d > 0 ? d * 0.1 : 0); exit; }',
  '    st = d * 0.08; ed = d * 0.92; step = (ed - st) / (cnt - 1);',
  '    for (i = 0; i < cnt; i++) printf "%.3f\\n", st + i * step;',
  '  }\')"',
  '  vf="scale=\'trunc(min(iw,${max_w})/2)*2\':-2"',
  '  frame_ts=()',
  '  frame_b64=()',
  '  for ts in $timestamps; do',
  '    b64="$(ffmpeg -hide_banner -loglevel error -ss "$ts" -i "$mp4" -frames:v 1 -vf "$vf" -q:v 4 -f image2pipe -vcodec mjpeg pipe:1 2>/dev/null | base64 | tr -d \'\\n\' || true)"',
  '    if [ -n "$b64" ]; then',
  '      frame_ts+=("$ts")',
  '      frame_b64+=("$b64")',
  '    fi',
  '  done',
  '  if [ "${#frame_b64[@]}" -gt 0 ]; then',
  '    printf "META\\toriginal\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$mp4_size" "$mp4_mtime" "${dur:-}" "$vw" "$vh"',
  '    i=0',
  '    while [ "$i" -lt "${#frame_b64[@]}" ]; do',
  '      printf "FRAME\\t%s\\t%s\\n" "${frame_ts[$i]}" "${frame_b64[$i]}"',
  '      i=$((i + 1))',
  '    done',
  '    exit 0',
  '  fi',
  '  emit_thumb',
  '  exit 0',
  'fi',
  'emit_thumb',
].join('\n');

// 列出微信实例内明文缓存的视频文件（只读，不启动容器，不暴露真实 wxid）。
export async function listWechatVideos(inst: Instance, limit = DEFAULT_VIDEO_LIST_LIMIT): Promise<WechatVideoItem[]> {
  assertWechatInstance(inst);
  const res = await execInputScript(inst, WECHAT_LIST_VIDEOS_SCRIPT, [], 6);
  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || `读取视频列表失败，退出码 ${res.exitCode}`).trim().slice(0, 300));
  }
  return parseWechatVideoList(res.stdout, limit);
}

// 查看指定（或最新）微信视频的关键帧（单次 docker exec + ffmpeg 管道直出 JPEG，不落临时文件；未下载 .mp4 时回退高清封面）。
export async function inspectWechatVideo(
  inst: Instance,
  opts: WechatVideoInspectOptions = {},
): Promise<WechatVideoInspectResult> {
  assertWechatInstance(inst);
  const t0 = Date.now();

  let targetVideoId = (opts.videoId ?? '').trim();
  if (!targetVideoId) {
    const latest = await listWechatVideos(inst, 1);
    if (latest.length === 0) {
      throw new VideoInspectError('video_not_found', '实例内暂无微信视频缓存');
    }
    targetVideoId = latest[0].videoId;
  }

  const { accountIndex, ym, stem } = parseWechatVideoId(targetVideoId);
  const reqFrames =
    opts.frames !== undefined
      ? Math.max(1, Math.min(Math.floor(opts.frames), MAX_VIDEO_FRAMES))
      : 0;
  const maxWidth =
    opts.maxWidth !== undefined
      ? Math.max(MIN_VIDEO_MAX_WIDTH, Math.min(Math.floor(opts.maxWidth), MAX_VIDEO_MAX_WIDTH))
      : DEFAULT_VIDEO_MAX_WIDTH;

  let rawBuf: Buffer;
  try {
    rawBuf = await execCaptureBuffer(
      inst,
      [
        'timeout',
        '-k',
        '1',
        String(VIDEO_EXEC_TIMEOUT_SEC),
        'bash',
        '-c',
        WECHAT_INSPECT_VIDEO_SCRIPT,
        'woc-video',
        String(accountIndex),
        ym,
        stem,
        String(reqFrames),
        String(maxWidth),
      ],
      'abc',
      (VIDEO_EXEC_TIMEOUT_SEC + 3) * 1000,
      VIDEO_STDOUT_MAX_BYTES,
      '读取视频',
    );
  } catch (e: any) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('video_not_found')) {
      throw new VideoInspectError('video_not_found', `未找到指定视频：${targetVideoId}`);
    }
    if (msg.includes('没有 ffmpeg') || msg.includes('退出码 127')) {
      throw new VideoInspectError('ffmpeg_missing', '实例镜像里没有 ffmpeg，请先升级实例');
    }
    throw e;
  }

  return parseWechatVideoInspect(rawBuf.toString('utf8'), targetVideoId, Date.now() - t0);
}

