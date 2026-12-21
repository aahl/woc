import { createHash } from 'node:crypto';
import { assertInputOk, execCaptureBuffer, execInputScript, InputCommandError, wechatWindowInfo } from './mcp-desktop.js';
import type { SessionFingerprint } from './mcp-desktop.js';
import type { ChatOcr, OcrLine } from './open-chat.js';
import type { Instance } from './store.js';

const probe = String.raw`
set -eu -o pipefail
export DISPLAY="$1"
main="$2"
geometry() { xwininfo -id "$1" | awk '/Absolute upper-left X:|Absolute upper-left Y:|Width:|Height:/{print $NF}' | paste -sd ' ' -; }
active=$(xdotool getactivewindow)
case "$(xdotool getwindowname "$main")" in 微信|Weixin|WeChat) ;; *) exit 3;; esac
ids=$(xdotool search --onlyvisible --class '^wechat$')
grep -Fxq "$main" <<< "$ids" || exit 3
read -r wx wy ww wh <<< "$(geometry "$main")"
other=$(grep -vx "$main" <<< "$ids" || :)
if [ -z "$other" ]; then
  [ "$active" = "$main" ] || exit 4
  printf 'ready\n'
elif [[ "$other" =~ ^[0-9]+$ ]]; then
  read -r x y w h <<< "$(geometry "$other")"
  [ "$x" -ge "$wx" ] && [ "$y" -ge "$wy" ] && [ "$((x+w))" -le "$((wx+ww))" ] && [ "$((y+h))" -le "$((wy+wh))" ] || exit 3
  [ "$x" -ge 0 ] && [ "$y" -ge 0 ] && [ "$w" -gt 0 ] && [ "$h" -gt 0 ] || exit 3
  if [ "$active" = "$main" ] && [ "$x" = "$((wx+73))" ] && [ "$y" = "$((wy+72))" ] && [ "$w" -ge 180 ] && [ "$h" -ge 33 ]; then
    printf 'search %s %s %s %s %s\n' "$other" "$x" "$y" "$w" "$h"
  elif [ "$active" = "$other" ]; then
    props=$(xprop -id "$other" WM_TRANSIENT_FOR _NET_WM_WINDOW_TYPE _NET_WM_STATE)
    owner=$(awk '/^WM_TRANSIENT_FOR.*window id #/{print $NF}' <<< "$props")
    if [[ "$owner" =~ ^0x[0-9a-fA-F]+$ ]] && [ "$((owner))" = "$main" ]; then
      printf 'dialog %s %s %s %s %s\n' "$other" "$x" "$y" "$w" "$h"
    elif grep -Eq '_NET_WM_WINDOW_TYPE_DIALOG|_NET_WM_STATE_MODAL' <<< "$props"; then
      pid=$(xdotool getwindowpid "$other")
      [[ "$pid" =~ ^[1-9][0-9]*$ ]] && [ "$pid" = "$(xdotool getwindowpid "$main")" ] || exit 3
      printf 'dialog %s %s %s %s %s\n' "$other" "$x" "$y" "$w" "$h"
    else
      exit 3
    fi
  else
    exit 4
  fi
else
  exit 3
fi`;

const grab = 'ffmpeg -v error -draw_mouse 0 -f x11grab -video_size "$3x$4" -i "$DISPLAY+$1,$2" -frames:v 1 -f image2pipe -vcodec png -';

export function queueDialogCancelPoint(lines: OcrLine[], width: number, height: number): { x: number; y: number } | null {
  const buttons = lines.filter(({ text }) => /^(取消|Cancel)$/.test(text.trim()));
  if (buttons.length !== 1) return null;
  const [{ box: [x1, y1, x2, y2], score }] = buttons;
  // Only the explicit, fully visible button label in the dialog's action area.
  if (score < 0.95 || x1 < 0 || y1 < height / 2 || x2 > width || y2 > height || x2 <= x1 || y2 <= y1) return null;
  return { x: Math.floor((x1 + x2) / 2), y: Math.floor((y1 + y2) / 2) };
}

export function queueEditorEmpty(fp: Pick<SessionFingerprint, 'editorRegion' | 'editorGray'>): boolean {
  const { width, height } = fp.editorRegion;
  const gray = fp.editorGray;
  if (width < 80 || height < 32 || gray.length !== width * height) return false;
  const bg = gray[(height - 1) * width + (width >> 1)];
  if (bg < 230) return false;
  // The light-theme rounded composer border is visible in the native sample.
  // Its top two horizontal lines and left arc sit outside the text/attachment interior.
  let left = width, right = -1, top = height, bottom = -1, count = 0;
  for (let y = 3; y < height; y++) {
    for (let x = y < 12 ? 12 : 9; x < width; x++) {
      if (Math.abs(gray[y * width + x] - bg) <= 8) continue;
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      count++;
    }
  }
  // When focused, only a thin, fixed-position insertion caret is allowed.
  return count === 0 || (left >= 18 && right <= 22 && right - left <= 1 && top >= 10 && top <= 14 &&
    bottom - top >= 18 && bottom - top <= 23 && count >= bottom - top + 1);
}

async function inspectQueueDesktop(inst: Instance, display: string, main: string): Promise<string> {
  if (!/^\d+$/.test(main) || !/^:\d+(\.\d+)?$/.test(display)) {
    throw new InputCommandError('input_precondition_failed', 'no', '无法确认微信主窗口');
  }
  const result = await execInputScript(inst, probe, ['woc-queue-desktop', display, main], 4);
  if (result.exitCode !== 0) throw new InputCommandError('input_precondition_failed', 'no', '无法确认微信桌面状态');
  return result.stdout.trim();
}

export async function checkQueueDesktop(inst: Instance): Promise<void> {
  const { display, wechatWindow } = await wechatWindowInfo(inst);
  if (!wechatWindow || await inspectQueueDesktop(inst, display, wechatWindow.id) !== 'ready') {
    throw new InputCommandError('input_precondition_failed', 'no', '微信主窗口未就绪');
  }
}

// Caller holds the instance input lock. This never activates a window or presses Return.
export async function prepareQueueDesktop(inst: Instance, human: () => boolean, ocr: ChatOcr): Promise<void> {
  const unsafe = () => new InputCommandError('input_precondition_failed', 'no', '无法确认微信弹窗可安全取消');
  const info = await wechatWindowInfo(inst);
  const main = info.wechatWindow?.id;
  if (!main) throw unsafe();
  const args = [info.display, main];
  const inspect = () => inspectQueueDesktop(inst, info.display, main);
  const original = await inspect();
  if (original === 'ready') return;
  const match = /^(search|dialog) (\d+) (\d+) (\d+) (\d+) (\d+)$/.exec(original);
  if (!match) throw unsafe();
  const [, kind, , x, y, w, h] = match;
  const guard = `[ "$(\n${probe}\n)" = "$3" ] || exit 3\nexport DISPLAY="$1"`;
  let action = 'xdotool key Escape';
  const actionArgs = [...args, original];
  if (kind === 'dialog') {
    const png = await execCaptureBuffer(inst, ['timeout', '-k', '1', '4', 'bash', '-c', 'export DISPLAY="$5"\n' + grab, 'woc-queue-dialog', x, y, w, h, info.display]);
    const point = queueDialogCancelPoint(await ocr(png), Number(w), Number(h));
    if (!point) throw unsafe();
    action = [
      'live=$( (shift 3; ' + grab + ') | sha256sum | cut -d" " -f1)',
      '[ "$live" = "$8" ] || exit 3',
      'read -r ox oy < <(xdotool getmouselocation | awk \'{sub(/^x:/,"",$1); sub(/^y:/,"",$2); print $1,$2}\')',
      'trap \'xdotool mousemove "$ox" "$oy" 2>/dev/null || :\' EXIT',
      'xdotool mousemove "$9" "${10}"',
      'xdotool getmouselocation | grep -q "^x:$9 y:${10} " || exit 3',
      guard,
      'xdotool click 1',
    ].join('\n');
    actionArgs.push(x, y, w, h, createHash('sha256').update(png).digest('hex'), String(Number(x) + point.x), String(Number(y) + point.y));
  }
  if (human()) throw new InputCommandError('input_precondition_failed', 'no', '有人正在操作微信，未清理弹窗');
  assertInputOk(await execInputScript(inst, `set -eu -o pipefail\n${guard}\n${action}\nsleep .35`, ['woc-queue-dismiss', ...actionArgs], 6), '取消微信弹窗');
  if (await inspect().catch(() => '') !== 'ready') throw new InputCommandError('input_failed', 'unknown', '未能确认微信弹窗已关闭');
}
