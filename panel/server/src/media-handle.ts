// media_id：AES-256-GCM 加密包裹（doc §15.2）。
// 明文包 {chat, local_id, file_md5, kind, create_time, iat, exp}，密钥 = SHA256(MCP_AUTH_TOKEN)。
// URL 上只有乱码；解密同时完成防篡改（GCM 认证失败 = 403）；过期在包里自带。
// 单独成模块：events.ts 与 msgdb.ts 都要用，避免两者互相导入。

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export interface MediaHandlePayload {
  chat: string;
  local_id: number;
  file_md5: string;
  kind: string;
  create_time: number;
  iat: number;
  exp: number;
}

const DEFAULT_TTL_MS = 24 * 3600 * 1000;

function mediaKey(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** 签发句柄；token 为空或字段缺失时返回 null。 */
export function signMediaId(
  token: string,
  info: { chat: string; local_id: number; file_md5: string; kind: string; create_time: number },
  ttlMs: number = DEFAULT_TTL_MS,
): string | null {
  if (!token || !info.chat || !info.file_md5 || !info.kind) return null;
  const payload: MediaHandlePayload = {
    chat: info.chat,
    local_id: info.local_id,
    file_md5: info.file_md5,
    kind: info.kind,
    create_time: info.create_time,
    iat: Date.now(),
    exp: Date.now() + ttlMs,
  };
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', mediaKey(token), nonce);
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64url');
}

/** 验句柄：认证失败、过期、字段缺失一律返回 null（调用方 403，不要区分原因以免探测）。 */
export function verifyMediaId(token: string, id: string): MediaHandlePayload | null {
  if (!token || !id) return null;
  try {
    const buf = Buffer.from(id, 'base64url');
    if (buf.length < 12 + 16 + 2) return null;
    const nonce = buf.subarray(0, 12);
    const tag = buf.subarray(buf.length - 16);
    const ct = buf.subarray(12, buf.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', mediaKey(token), nonce);
    decipher.setAuthTag(tag);
    const json = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    const p = JSON.parse(json) as MediaHandlePayload;
    if (typeof p.exp !== 'number' || p.exp < Date.now()) return null;
    if (typeof p.chat !== 'string' || typeof p.local_id !== 'number') return null;
    return p;
  } catch {
    return null;
  }
}
