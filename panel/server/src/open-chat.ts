import type { Instance } from './store.js';
import {
  clickChatSearchResult, dismissChatSearch, encodeGrayPng, InputCommandError, MIN_HEADER_INK_PIXELS, parsePngDimensions,
  searchChatInInstance, type ChatSearchPopup, type SessionFingerprint,
} from './mcp-desktop.js';
import { msgdbOpenChatTarget, type MsgdbResult } from './msgdb.js';

export type ChatKind = 'contact' | 'group';
export interface OcrLine { box: [number, number, number, number]; text: string; score: number }
export type ChatOcr = (png: Buffer, crop?: { x: number; y: number; width: number; height: number }) => Promise<OcrLine[]>;

const sections: Record<string, ChatKind | null> = {
  联系人: 'contact', 群聊: 'group', 搜索网络结果: null, 聊天记录: null,
  功能: null, 更多: null, 最近使用过的小程序: null, 收藏: null,
};
const avatarWidth = 48;
const normalize = (text: string) => text.replace(/[ \u00a0\u3000]/g, '');

export function matchesOpenChatTitle(title: string, name: string, kind: ChatKind, count: unknown): boolean {
  const wanted = normalize(name);
  const seen = normalize(title);
  return !!wanted && (seen === wanted || (kind === 'group' && Number.isSafeInteger(count) && Number(count) > 0 &&
    (seen === `${wanted}(${count})` || seen === `${wanted}（${count}）`)));
}

function visibleChatCandidates(lines: OcrLine[], height: number, kind: ChatKind) {
  const headers = lines.filter((r) => r.box[0] < 45 && r.score >= .9 && Object.hasOwn(sections, r.text))
    .sort((a, b) => a.box[1] - b.box[1]);
  const candidates: OcrLine['box'][] = [];
  for (const [i, header] of headers.entries()) {
    if (sections[header.text] !== kind) continue;
    const end = headers[i + 1]?.box[1] ?? height;
    let count = 0;
    for (const row of lines) {
      const [x, y, , bottom] = row.box;
      if (x < avatarWidth || x > 100 || y < header.box[3] || y >= end || /^(?:包含|微信号[:：])/.test(row.text)) continue;
      if (row.score < .8 || bottom + 5 >= end) return null;
      candidates.push(row.box);
      count++;
    }
    if (count === 0) return null;
  }
  return candidates;
}

export function createChatOcr(endpoint: string): ChatOcr {
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid MCP_CHAT_OCR_URL');
  return async (png, crop) => {
    const params = new URL(url);
    if (crop) for (const [k, v] of Object.entries(crop)) params.searchParams.set(k, String(v));
    const res = await fetch(params, { method: 'POST', body: png as Buffer<ArrayBuffer>, headers: { 'Content-Type': 'image/png' },
      redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!res.ok || !res.body) throw new Error('chat_ocr_unavailable');
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 65536) { await reader.cancel(); throw new Error('chat_ocr_invalid_response'); }
      chunks.push(value);
    }
    const rows: unknown = JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
    if (!Array.isArray(rows) || !rows.every((r) => r && typeof r.text === 'string' && Number.isFinite(r.score) && r.score >= 0 && r.score <= 1 &&
      Array.isArray(r.box) && r.box.length === 4 && r.box.every((n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0))) {
      throw new Error('chat_ocr_invalid_response');
    }
    return rows.filter((r: OcrLine) => r.text.trim());
  };
}

export interface OpenChatDeps {
  ocr: ChatOcr;
  capture: (inst: Instance) => Promise<SessionFingerprint>;
  lookup?: (inst: Instance, username: string) => Promise<MsgdbResult>;
  search?: typeof searchChatInInstance;
  click?: typeof clickChatSearchResult;
  dismiss?: typeof dismissChatSearch;
}

export type OpenChatResult = { ok: true; fingerprint: SessionFingerprint } |
  { ok: false; error: string; click_attempted: boolean; desktop_uncertain: boolean };

export async function openChat(inst: Instance, username: string, deps: OpenChatDeps, human: () => boolean, allowAlreadyOpen = false): Promise<OpenChatResult> {
  let popup: ChatSearchPopup | null = null;
  let clicked = false;
  let desktopUncertain = false;
  const failure = (error: string) => ({ ok: false as const, error, click_attempted: clicked, desktop_uncertain: desktopUncertain });
  const open = async (): Promise<OpenChatResult> => {
    try {
      const target = await (deps.lookup ?? msgdbOpenChatTarget)(inst, username);
      if (!target.ok) return failure(target.error ?? 'chat_lookup_failed');
      const { name, kind, member_count } = target;
      if (typeof name !== 'string' || !normalize(name) || (kind !== 'group' && kind !== 'contact')) return failure('chat_lookup_failed');
      if (human()) return failure('human_in_control');

      // 快速路径：当前桌面已经停在这个会话，就不再打开搜索、不点击。
      // 仅发送任务允许；显式的「打开会话」仍走完整校验。
      if (allowAlreadyOpen) {
        try {
          const fp = await deps.capture(inst);
          if (fp.headerInkPixels >= MIN_HEADER_INK_PIXELS) {
            const header = encodeGrayPng(fp.headerGray, fp.headerRegion.width, fp.headerRegion.height);
            const title = await deps.ocr(header);
            // 快速路径要更严格：群聊必须带成员数，避免把同名但不同的群当成已打开
            const seen = normalize(title[0]?.text ?? '');
            const wanted = normalize(name);
            const exact = kind === 'group' && Number.isSafeInteger(member_count) && Number(member_count) > 0
              ? seen === `${wanted}(${member_count})` || seen === `${wanted}（${member_count}）`
              : seen === wanted;
            if (title.length === 1 && title[0].score >= .8 && exact && !human()) {
              return { ok: true, fingerprint: fp };
            }
          }
        } catch {
          /* 读当前标题失败就走原来的搜索路径 */
        }
      }
      if (human()) return failure('human_in_control');

      desktopUncertain = true;
      popup = await (deps.search ?? searchChatInInstance)(inst, name, human);
      if (!popup) return failure('search_popup_unverified');
      const { width, height } = popup.rect;
      const dims = parsePngDimensions(popup.png);
      if (dims.width !== width || dims.height !== height) return failure('search_popup_unverified');
      const candidates = visibleChatCandidates(await deps.ocr(popup.png), height, kind);
      if (!candidates) return failure('search_results_unverified');
      if (candidates.length !== 1) return failure(candidates.length ? 'ambiguous_chat' : 'chat_not_found');
      const [[left, top, right, bottom]] = candidates;
      if (right > width || right <= left || bottom <= top) return failure('search_results_unverified');
      const y = Math.max(0, top - 6);
      const lines = await deps.ocr(popup.png, { x: avatarWidth, y, width: width - avatarWidth, height: Math.min(height, bottom + 6) - y });
      const names = lines.filter((r) => r.box[0] < 60 && r.score >= .8);
      if (names.length !== 1 || normalize(names[0].text) !== normalize(name)) return failure('chat_name_mismatch');
      if (human()) return failure('human_in_control');
      clicked = true;
      const popupMain = popup.main;
      await (deps.click ?? clickChatSearchResult)(inst, popup, { x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) });
      popup = null;
      const fp = await deps.capture(inst);
      if (fp.headerInkPixels < MIN_HEADER_INK_PIXELS || fp.wechatWindow.id !== popupMain) return failure('opened_title_unverified');
      const header = encodeGrayPng(fp.headerGray, fp.headerRegion.width, fp.headerRegion.height);
      const title = await deps.ocr(header);
      if (title.length !== 1 || title[0].score < .8 || !matchesOpenChatTitle(title[0].text, name, kind, member_count)) {
        return failure('opened_title_mismatch');
      }
      if (human()) return failure('human_in_control');
      return { ok: true, fingerprint: fp };
    } catch (e) {
      const code = e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' && /^[a-z_]+$/.test(e.code) ? e.code : 'open_chat_failed';
      // A pre-input rejection during search has no popup to clean up. The same
      // rejection after search does not prove the popup or chat is unchanged.
      if (!popup && !clicked && e instanceof InputCommandError && e.dispatched === 'no') desktopUncertain = false;
      return failure(code);
    }
  };
  const result = await open();
  if (popup && !human() && !result.ok) {
    try {
      await (deps.dismiss ?? dismissChatSearch)(inst, popup);
      return { ...result, desktop_uncertain: clicked };
    } catch {
      // The search popup is no longer safely identifiable or did not close.
    }
  }
  return result;
}
