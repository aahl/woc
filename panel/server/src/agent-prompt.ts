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
  allowMedia?: boolean;
  maxSendsPerTurn?: number;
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

function rules(mode: 'observe' | 'auto', isGroup: boolean, username: string, now: Date, allowMedia = false, maxSends = 1): string {
  const lines = [
    '规则：',
    isGroup ? '- 群聊回复正文以“@对方昵称 ”开头，这是纯文本，不是真正的 @。' : '- 私聊不要加 @。',
    '- 纯文本，不用 Markdown、列表或代码块；不超过 500 字，尽量 200~300。',
    '- 只根据工具查到的内容回答；不确定就说不知道，不要编。',
    `- 只能操作当前会话；发送时 username 必须是 ${username}。`,
  ];
  if (mode === 'auto') {
    const sendLimit = maxSends === 0 ? '一轮可以发多条，但不要刷屏；发完结束。'
      : maxSends === 1 ? '一轮最多一条，发完结束。'
      : `一轮最多 ${maxSends} 条，发完结束。`;
    lines.push(
      '- 要回复就调用 woc_queue_send，不要只在回答里写正文；' + sendLimit,
      '- 一次收到多条消息时，按时间顺序逐条处理每一条需要回复的消息，不要只回最后一条。',
      '- 不需要回复时不要调用工具，直接结束。',
      '- queued/running 只是排队，不代表已发送；遇到 blocked 或不确定不要重试。',
    );
    lines.push(allowMedia
      ? '- 图片可以直接用 woc_queue_send kind=image + image_base64；视频必须先用 woc_prepare_file 传一个公网 http/https 视频 URL，拿到 file_token 后再用 kind=video。没有可用地址就用文字说明。'
      : '- 不要尝试发送图片、视频或文件。');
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
  const { mode, chat, chatName, isGroup, username, messages, promptOverride, trigger, instanceName, now, allowMedia, maxSendsPerTurn } = input;
  const history = messages.slice(-MAX_HISTORY).map(formatMessage).join('\n');
  const persona = (promptOverride ?? '').trim();
  const text = [
    `你是微信会话「${chatName || chat}」的回复助手，运行在实例「${instanceName}」里。`,
    `会话类型：${isGroup ? '群聊' : '私聊'}；username：${chat}；触发原因：${trigger}；模式：${mode}。`,
    '',
    persona || '',
    rules(mode, isGroup, username, now, allowMedia === true, maxSendsPerTurn ?? 1),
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
  allowMedia?: boolean;
  maxSendsPerTurn?: number;
}

export function buildTurnPrompt(input: TurnInput): string {
  const { mode, isGroup, username, messages, trigger, allowMedia, maxSendsPerTurn } = input;
  const lines = messages.map(formatMessage).join('\n');
  const maxSends = maxSendsPerTurn ?? 1;
  const limit = maxSends === 0 ? '可以发多条，但不要刷屏' : `最多 ${maxSends} 条`;
  const media = allowMedia
    ? '图片用 kind=image + base64；视频先调 woc_prepare_file 传公网 URL，拿 file_token 再发 kind=video。'
    : '不要尝试图片/视频/文件。';
  const reminder = mode === 'auto'
    ? `需要回复就调用 woc_queue_send（username 用上面这个），${limit}；不需要就结束。${media}`
    : '观察模式：把建议回复作为最终回答；不需要回复只输出 <no_reply>。';
  const multi = messages.length > 1 ? `本次一次收到 ${messages.length} 条消息，请按时间顺序逐条处理，不要只回最后一条。\n` : '';
  return [
    `新消息（触发原因：${trigger}）：`,
    lines || '（无）',
    '',
    `${multi}提醒：${reminder}${isGroup ? '群聊正文以“@对方昵称 ”开头。' : ''}不要超过 500 字。username=${username}`,
  ].join('\n');
}
