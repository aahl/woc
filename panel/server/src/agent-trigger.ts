/**
 * 触发判定：决定一条消息要不要叫醒某个会话的 agent。
 *
 * 只看已确认的方向和文字/图片；`is_self` 为 null 时一律不触发。
 */

import type { AgentChatConfig } from './store.js';

export interface TriggerMessage {
  local_id: number;
  ts: number;
  type: string;
  preview: string;
  is_self: boolean | null;
  mention_self: boolean;
}

export interface TriggerOptions {
  nowSec: number;
  lastTriggerAt?: number;
  /** 默认 10 秒 */
  cooldownSec?: number;
  /** 超过这个时长的积压不回复，默认 15 分钟 */
  backlogSec?: number;
  /** 群聊设为 all 时，任何文本都触发 */
  all?: boolean;
}

export type TriggerReason = 'private' | 'mention' | 'keyword' | 'all' | 'cooldown' | 'backlog' | 'self' | 'unknown' | 'ignored';

export interface TriggerDecision {
  trigger: boolean;
  reason: TriggerReason;
  keyword?: string;
}

const DEFAULT_COOLDOWN_SEC = 10;
const DEFAULT_BACKLOG_SEC = 15 * 60;
const TRIGGER_TYPES = new Set(['text', 'image']);

export function keywordHit(text: string, keywords: string[] | undefined): string | undefined {
  if (!keywords?.length || !text) return undefined;
  const haystack = text.toLocaleLowerCase();
  for (const raw of keywords) {
    const word = raw.trim();
    if (word.length < 2) continue;
    if (haystack.includes(word.toLocaleLowerCase())) return word;
  }
  return undefined;
}

export function shouldTrigger(
  cfg: Pick<AgentChatConfig, 'mode' | 'keywords'> | undefined,
  isGroup: boolean,
  msg: TriggerMessage,
  opts: TriggerOptions,
): TriggerDecision {
  if (!cfg || cfg.mode === 'off') return { trigger: false, reason: 'ignored' };
  if (msg.is_self === null) return { trigger: false, reason: 'unknown' };
  if (msg.is_self) return { trigger: false, reason: 'self' };
  if (!TRIGGER_TYPES.has(msg.type)) return { trigger: false, reason: 'ignored' };

  if (msg.ts > 0 && opts.nowSec - msg.ts > (opts.backlogSec ?? DEFAULT_BACKLOG_SEC)) {
    return { trigger: false, reason: 'backlog' };
  }
  const cooldown = opts.cooldownSec ?? DEFAULT_COOLDOWN_SEC;
  if (opts.lastTriggerAt !== undefined && opts.nowSec - opts.lastTriggerAt < cooldown) {
    return { trigger: false, reason: 'cooldown' };
  }

  if (!isGroup) return { trigger: true, reason: 'private' };
  if (msg.mention_self) return { trigger: true, reason: 'mention' };
  if (opts.all) return { trigger: true, reason: 'all' };
  const keyword = keywordHit(msg.preview, cfg.keywords);
  if (keyword) return { trigger: true, reason: 'keyword', keyword };
  return { trigger: false, reason: 'ignored' };
}

/** 一批消息里挑出第一条触发；返回它和原因。 */
export function pickTrigger(
  cfg: Pick<AgentChatConfig, 'mode' | 'keywords'> | undefined,
  isGroup: boolean,
  messages: TriggerMessage[],
  opts: TriggerOptions,
): { message: TriggerMessage; decision: TriggerDecision } | null {
  for (const message of messages) {
    const decision = shouldTrigger(cfg, isGroup, message, opts);
    if (decision.trigger) return { message, decision };
  }
  return null;
}
