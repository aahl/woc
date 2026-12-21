// 视频导入：面板侧下载 URL → 临时文件，供 woc_prepare_file 写进实例。
// 安全要点：只允许 http/https；每一跳都校验解析出的 IP（防 DNS rebinding）；禁私网 / loopback / link-local /
// metadata；限制大小与总时长；下载到临时文件，不把整个视频读进内存。
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export type MediaImportErrorCode =
  | 'invalid_url'
  | 'url_scheme_not_allowed'
  | 'url_credentials_not_allowed'
  | 'url_blocked_address'
  | 'too_many_redirects'
  | 'upstream_not_ok'
  | 'file_too_large'
  | 'download_timeout'
  | 'download_failed';

export class MediaImportError extends Error {
  readonly code: MediaImportErrorCode;
  constructor(code: MediaImportErrorCode, message: string) {
    super(message);
    this.name = 'MediaImportError';
    this.code = code;
  }
}

export interface ImportedMedia {
  filePath: string;
  sizeBytes: number;
  sha256: string;
  finalUrl: string;
}

const MAX_REDIRECTS = 3;
const CONNECT_TIMEOUT_MS = 15_000;
const TOTAL_TIMEOUT_MS = 300_000;

// IPv4 / IPv6 私有或不可路由地址。allowPrivate 只放开 RFC1918 等内网，link-local 与 metadata 永远拒绝。
export function isBlockedAddress(ip: string, allowPrivate: boolean): boolean {
  const v = ip.trim().toLowerCase();
  const family = isIP(v);
  if (family === 4) {
    const parts = v.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 127) return true; // 本机 / 保留
    if (a === 169 && b === 254) return true; // link-local + cloud metadata，永远拒绝
    if (a === 100 && b >= 64 && b <= 127) return !allowPrivate; // CGNAT
    if (a === 10) return !allowPrivate;
    if (a === 172 && b >= 16 && b <= 31) return !allowPrivate;
    if (a === 192 && b === 168) return !allowPrivate;
    if (a === 192 && b === 0) return !allowPrivate;
    if (a === 198 && (b === 18 || b === 19)) return !allowPrivate;
    if (a >= 224) return true; // 组播 / 保留
    return false;
  }
  if (family === 6) {
    if (v === '::1' || v === '::') return true;
    // IPv4-mapped（::ffff:10.0.0.1）按 IPv4 规则再判一次
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
    if (mapped) return isBlockedAddress(mapped[1], allowPrivate);
    if (v.startsWith('fe80') || v.startsWith('fec0')) return true; // link-local
    if (v.startsWith('fc') || v.startsWith('fd')) return !allowPrivate; // ULA
    return false;
  }
  return true;
}

// 自定义 lookup：解析域名后校验 IP，把连接钉在通过校验的地址上（防 rebinding）。
function guardedLookup(allowPrivate: boolean) {
  return (
    hostname: string,
    options: unknown,
    callback: (err: NodeJS.ErrnoException | null, address?: string | Array<{ address: string; family: number }>, family?: number) => void,
  ) => {
    const wantsAll = !!(options && typeof options === 'object' && (options as { all?: boolean }).all);
    const done = (address: string, family: number) => {
      if (wantsAll) callback(null, [{ address, family }], family);
      else callback(null, address, family);
    };
    if (isIP(hostname)) {
      if (isBlockedAddress(hostname, allowPrivate)) {
        callback(new MediaImportError('url_blocked_address', `URL 指向不允许的地址：${hostname}`));
        return;
      }
      done(hostname, isIP(hostname));
      return;
    }
    dns.lookup(hostname, (err, address, family) => {
      if (err) {
        callback(err);
        return;
      }
      if (!address || isBlockedAddress(address, allowPrivate)) {
        callback(new MediaImportError('url_blocked_address', `URL 域名解析到不允许的地址：${hostname}`));
        return;
      }
      done(address, family);
    });
  };
}

function safeNameFromUrl(u: URL): string {
  const base = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || 'video.mp4');
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120);
  return cleaned || 'video.mp4';
}

interface DownloadState {
  maxBytes: number;
  allowPrivate: boolean;
  deadline: number;
}

function downloadOnce(url: URL, state: DownloadState, redirects: number): Promise<ImportedMedia> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return Promise.reject(new MediaImportError('url_scheme_not_allowed', '只支持 http/https URL'));
  }
  if (url.username || url.password) {
    return Promise.reject(new MediaImportError('url_credentials_not_allowed', 'URL 不能带用户名/密码'));
  }
  // IP 字面量在发请求前就拒掉；域名交给自定义 lookup 在连接时校验。
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(literal) && isBlockedAddress(literal, state.allowPrivate)) {
    return Promise.reject(new MediaImportError('url_blocked_address', `URL 指向不允许的地址：${literal}`));
  }
  const remaining = state.deadline - Date.now();
  if (remaining <= 0) return Promise.reject(new MediaImportError('download_timeout', '下载超时'));

  const lib = url.protocol === 'https:' ? https : http;
  return new Promise<ImportedMedia>((resolve, reject) => {
    let settled = false;
    const fail = (e: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(overall);
      reject(e instanceof MediaImportError ? e : new MediaImportError('download_failed', e instanceof Error ? e.message : String(e)));
    };
    const overall = setTimeout(() => {
      req.destroy();
      fail(new MediaImportError('download_timeout', '下载超时'));
    }, remaining);

    const req = lib.request(
      url,
      {
        method: 'GET',
        lookup: guardedLookup(state.allowPrivate) as any,
        headers: { 'user-agent': 'WechatOnCloud-media-import/1.0', accept: 'video/*,application/octet-stream,*/*' },
        timeout: CONNECT_TIMEOUT_MS,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          const loc = res.headers.location;
          if (!loc) return fail(new MediaImportError('upstream_not_ok', '重定向缺少 Location'));
          if (redirects >= MAX_REDIRECTS) return fail(new MediaImportError('too_many_redirects', '重定向次数过多'));
          let next: URL;
          try {
            next = new URL(loc, url);
          } catch {
            return fail(new MediaImportError('invalid_url', '重定向地址不合法'));
          }
          clearTimeout(overall);
          settled = true;
          downloadOnce(next, state, redirects + 1).then(resolve, reject);
          return;
        }
        if (status !== 200) {
          res.resume();
          return fail(new MediaImportError('upstream_not_ok', `上游返回 HTTP ${status}`));
        }
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > state.maxBytes) {
          res.resume();
          return fail(new MediaImportError('file_too_large', `文件超过上限 ${state.maxBytes} 字节`));
        }

        const tmp = join(tmpdir(), `woc-media-${Date.now()}-${randomBytes(6).toString('hex')}`);
        const hash = createHash('sha256');
        let size = 0;
        const counter = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            size += chunk.length;
            if (size > state.maxBytes) {
              cb(new MediaImportError('file_too_large', `文件超过上限 ${state.maxBytes} 字节`));
              return;
            }
            hash.update(chunk);
            cb(null, chunk);
          },
        });
        const out = createWriteStream(tmp, { mode: 0o600 });
        pipeline(res, counter, out)
          .then(() => {
            if (settled) return;
            settled = true;
            clearTimeout(overall);
            resolve({
              filePath: tmp,
              sizeBytes: size,
              sha256: hash.digest('hex'),
              finalUrl: url.toString(),
            });
          })
          .catch(async (e) => {
            await unlink(tmp).catch(() => {});
            fail(e);
          });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      fail(new MediaImportError('download_timeout', '连接超时'));
    });
    req.on('error', fail);
    req.end();
  });
}

// 下载视频到面板临时文件。调用方负责在使用后 unlink(filePath)。
export async function importVideoFromUrl(
  rawUrl: string,
  opts: { maxBytes: number; allowPrivate: boolean },
): Promise<ImportedMedia> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new MediaImportError('invalid_url', 'URL 不合法');
  }
  return downloadOnce(url, { maxBytes: opts.maxBytes, allowPrivate: opts.allowPrivate, deadline: Date.now() + TOTAL_TIMEOUT_MS }, 0);
}

export function videoNameFromUrl(rawUrl: string): string {
  try {
    return safeNameFromUrl(new URL(rawUrl));
  } catch {
    return 'video.mp4';
  }
}
