/**
 * 提示词拼装：冷启动简报和后续每轮的增量提醒。
 * 只做纯字符串，不碰容器/网络，方便单测。
 */

export interface PromptMessage {
  local_id: number;
  ts: number;
  sender: string;
  sender_name: string;
  type: string;
  preview: string;
  is_self: boolean | null;
}

export interface ColdStartInput {
  mode: 'observe' | 'auto';
  instanceName: string;
  chat: string;
  chatName: string;
  isGroup: boolean;
  username: string;
  now: Date;
  messages: PromptMessage[];
  promptOverride?: string | null;
  trigger: string;
}

const MAX_MESSAGE_CHARS = 200;
const MAX_HISTORY = 20;
const MAX_PROMPT_CHARS = 12_000;

function clock(ts: number): string {
  if (!ts) return '--:--';
  const d = new Date(ts * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatMessage(m: PromptMessage): string {
  const who = m.sender_name && m.sender_name !== m.sender ? `${m.sender_name}(${m.sender})` : (m.sender_name || m.sender);
  const text = (m.preview || '').replace(/\s+/g, ' ').slice(0, MAX_MESSAGE_CHARS);
  const own = m.is_self ? '[我] ' : '';
  const label = m.type && m.type !== 'text' ? `[${m.type}] ` : '';
  return `- ${clock(m.ts)} ${own}${who}: ${label}${text}`;
}

function rules(mode: 'observe' | 'auto', isGroup: boolean, username: string, now: Date): string {
  const lines = [
    '规则：',
    isGroup ? '- 群聊回复正文以“@对方昵称 ”开头，这是纯文本，不是真正的 @。' : '- 私聊不要加 @。',
    '- 纯文本，不用 Markdown、列表或代码块；不超过 500 字，尽量 200~300。',
    '- 只根据工具查到的内容回答；不确定就说不知道，不要编。',
    `- 只能操作当前会话；发送时 username 必须是 ${username}。`,
  ];
  if (mode === 'auto') {
    lines.push(
      '- 要回复就调用 woc_queue_send，不要只在回答里写正文；一轮最多一条，发完结束。',
      '- 不需要回复时不要调用工具，直接结束。',
      '- queued/running 只是排队，不代表已发送；遇到 blocked 或不确定不要重试。',
    );
  } else {
    lines.push(
      '- 当前是观察模式，没有发送工具；把建议回复作为最终回答输出，不要调用发送。',
      '- 不需要回复时只输出 <no_reply>。',
    );
  }
  lines.push(`- 当前时间：${now.toLocaleString('zh-CN', { hour12: false })}。`);
  return lines.join('\n');
}

export function buildColdStart(input: ColdStartInput): string {
  const { mode, chat, chatName, isGroup, username, messages, promptOverride, trigger, instanceName, now } = input;
  const history = messages.slice(-MAX_HISTORY).map(formatMessage).join('\n');
  const persona = (promptOverride ?? '').trim();
  const text = [
    `你是微信会话「${chatName || chat}」的回复助手，运行在实例「${instanceName}」里。`,
    `会话类型：${isGroup ? '群聊' : '私聊'}；username：${chat}；触发原因：${trigger}；模式：${mode}。`,
    '',
    persona || '',
    rules(mode, isGroup, username, now),
    '',
    `最近消息（最多 ${MAX_HISTORY} 条）：`,
    history || '（没有历史消息）',
  ].filter((part) => part !== '').join('\n');
  return text.length > MAX_PROMPT_CHARS ? text.slice(0, MAX_PROMPT_CHARS) : text;
}

export interface TurnInput {
  mode: 'observe' | 'auto';
  isGroup: boolean;
  username: string;
  messages: PromptMessage[];
  trigger: string;
}

export function buildTurnPrompt(input: TurnInput): string {
  const { mode, isGroup, username, messages, trigger } = input;
  const lines = messages.map(formatMessage).join('\n');
  const reminder = mode === 'auto'
    ? '需要回复就调用 woc_queue_send（username 用上面这个），一轮最多一条；不需要就结束。'
    : '观察模式：把建议回复作为最终回答；不需要回复只输出 <no_reply>。';
  return [
    `新消息（触发原因：${trigger}）：`,
    lines || '（无）',
    '',
    `提醒：${reminder}${isGroup ? '群聊正文以“@对方昵称 ”开头。' : ''}不要超过 500 字。username=${username}`,
  ].join('\n');
}
