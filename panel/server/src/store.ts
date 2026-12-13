import { chmodSync, readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';

export type Role = 'admin' | 'sub';

export interface User {
  id: string;
  username: string;
  role: Role;
  passwordHash: string;
  disabled: boolean;
  createdAt: string;
  // 该账户可访问的微信实例 id 列表。admin 隐式全部，忽略此字段。
  allowedInstances: string[];
  // 仍在使用初始默认密码时为 true，前端据此提示尽快改密；任意一次改密/重置后清除。
  mustChangePassword?: boolean;
  // 离线密码找回：在 accounts.json 手动把某用户置为 true，重启面板即重置其密码并清除此标记。
  // 兼容下划线写法 reset_password。
  resetPassword?: boolean;
  reset_password?: boolean;
}

// 初始默认管理员密码；管理员仍在用它时强烈提示改密。
const DEFAULT_ADMIN_PASSWORD = 'wechat';

// v1.2.0：实例可承载多种应用（不止微信）。同一镜像运行时按 appType 安装/启动对应应用。
export type AppType = 'wechat' | 'telegram' | 'chromium' | 'qq' | 'custom';
export const APP_TYPES: AppType[] = ['wechat', 'telegram', 'chromium', 'qq', 'custom'];
export const APP_LABELS: Record<AppType, string> = {
  wechat: '微信',
  telegram: 'Telegram',
  chromium: 'Chromium', // 与前端新建实例时的选项名一致（自动命名用）
  qq: 'QQ',
  custom: '自定义应用',
};
// 向后兼容：v1.2.0 之前创建的实例没有 appType 字段，一律视为微信。
export function instanceAppType(i: Instance): AppType {
  return i.appType && APP_TYPES.includes(i.appType) ? i.appType : 'wechat';
}

export type AgentChatMode = 'off' | 'observe' | 'auto';

// 单个会话的智能体配置（doc/agent.md §8）。只存和默认不同的字段。
export interface AgentChatConfig {
  mode: AgentChatMode;
  keywords?: string[];
  promptOverride?: string;
  model?: string;
  cooldownSec?: number;
  /** 允许发送图片/视频；默认 false（只发文字） */
  allowMedia?: boolean;
  /** 每轮最多真正发几条；1 = 默认，0 = 不限 */
  maxSendsPerTurn?: number;
}

export interface Instance {
  id: string; // 短 id，用于容器/卷命名
  name: string; // 显示名
  appType?: AppType; // 承载的应用类型；缺省（老实例）= wechat（见 instanceAppType）
  icon?: string; // 自定义图标：data: 图片(base64) 或 builtin:<key>；缺省按 appType 取默认图标
  containerName: string; // woc-wx-<id>
  volumeName: string; // woc-data-<id>
  kasmUser: string; // 随机生成，服务端注入反代，永不下发前端
  kasmPassword: string;
  createdAt: string;
  createdBy: string; // userId
  // 自定义应用（appType=custom）：用户上传的安装包信息，autostart 据此启动。
  customLaunch?: string; // 启动命令（容器内绝对路径或命令）
  // 自愈 watchdog 的"安全阀"，per-instance 覆盖全局默认；缺省时使用 env / 内置默认。
  // soft：内存超此值时，仅在"当前没有用户在远程会话"才主动重启（柔和自愈）；
  // hard：内存超此值时，无论是否有人在会话都重启（防止 OOM 拖垮宿主）。
  memSoftLimitMB?: number;
  memHardLimitMB?: number;
  // 实例绑定的微信账号：不带目录后缀的 wxid（doc/agent.md §5.2）。
  // 未启用智能体或还没绑定时为空。
  wxid?: string;
  // 智能体总开关；关闭时所有会话都不触发。
  agentEnabled?: boolean;
  // 使用哪个全局 agent 档案；空 = 默认档案（OpenCode）。
  defaultProfileId?: string;
  // 实例默认提示词；会话可以用 promptOverride 覆盖。
  agentPrompt?: string;
  // 按 username 的会话配置；不存在的会话默认 off。
  agentChats?: Record<string, AgentChatConfig>;
  // 容器还没建成功时的原因（#129）：创建/重试创建失败时写入，建成后清除。有值时面板启动不再自动重试
  // （重试多半又要拉镜像，会把面板开始监听拖上好几分钟），卡片显示「创建失败」等管理员点重试。
  // 创建开始时先写一个「未完成」占位：面板在创建途中重启时，重启后能看出这次创建没完成，而不是一个无解释的「未创建」。
  createError?: string; // 哪一步、为什么（人话）
  createErrorHint?: string; // 怎么办
  createErrorAt?: string;
}

// 面板级全局设置（持久化进 accounts.json）。
export interface AgentMount {
  hostPath: string;
  containerPath: string;
  readOnly: boolean;
}

export interface AgentProfile {
  id: string;
  name: string;
  /** 空 = 用 WOC_AGENT_IMAGE / 内置镜像 */
  image: string;
  /** 空 = 用 WOC_AGENT_ACP_CMD / 内置命令 */
  acpCommand: string;
  /** 空 = 用 agent 自己的默认模型 */
  model: string;
  /** 宿主目录映射（默认只读）；只允许 admin 配 */
  mounts: AgentMount[];
  /** 预装命令（逐条 sh -lc）；空 = 不预装 */
  preinstall: string[];
}

export interface Settings {
  // 实例桌面深色模式：由面板顶栏的主题开关统一控制（管理员）。true=实例内应用走深色。
  // 既作为新建/重启实例的初始明暗（经容器环境 WOC_DARK 下发），也用于对运行中实例实时切换。
  desktopDark?: boolean;
  agentProfiles?: AgentProfile[];
}

interface Data {
  users: User[];
  instances: Instance[];
  settings?: Settings;
}

const FILE = process.env.PANEL_DATA || '/data/panel/accounts.json';

let data: Data = { users: [], instances: [] };

function persist() {
  mkdirSync(dirname(FILE), { recursive: true, mode: 0o700 });
  const tmp = `${FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, FILE);
  chmodSync(FILE, 0o600);
}

function makeUser(username: string, password: string, role: Role): User {
  return {
    id: randomUUID(),
    username,
    role,
    passwordHash: bcrypt.hashSync(password, 10),
    disabled: false,
    createdAt: new Date().toISOString(),
    allowedInstances: [],
  };
}

export function initStore() {
  if (existsSync(FILE)) {
    data = JSON.parse(readFileSync(FILE, 'utf8'));
  } else {
    data = { users: [], instances: [] };
  }
  // 迁移：补齐新增字段，兼容旧账号文件
  if (!Array.isArray(data.instances)) data.instances = [];
  for (const u of data.users) {
    if (!Array.isArray(u.allowedInstances)) u.allowedInstances = [];
  }
  if (!data.users.some((u) => u.role === 'admin')) {
    const username = process.env.PANEL_ADMIN_USER || 'admin';
    const password = process.env.PANEL_ADMIN_PASSWORD || DEFAULT_ADMIN_PASSWORD;
    const admin = makeUser(username, password, 'admin');
    // 用默认密码初始化时标记，提醒尽快改密
    if (password === DEFAULT_ADMIN_PASSWORD) admin.mustChangePassword = true;
    data.users.push(admin);
    console.log(`[store] 已初始化管理员账号 '${username}'`);
  } else {
    // 兼容旧账号文件：管理员若仍能用默认密码登录，补打"需改密"标记
    for (const u of data.users) {
      if (u.role === 'admin' && u.mustChangePassword === undefined) {
        u.mustChangePassword = bcrypt.compareSync(DEFAULT_ADMIN_PASSWORD, u.passwordHash);
      }
    }
  }
  // 离线密码找回：忘记超管密码时，停掉面板 → 在 accounts.json 给该用户加 "resetPassword": true
  // → 重启面板。这里把其密码重置为 PANEL_ADMIN_PASSWORD（默认 wechat）、解禁，并清除标记。
  for (const u of data.users) {
    if ((u as any).resetPassword === true || (u as any).reset_password === true) {
      const pw = process.env.PANEL_ADMIN_PASSWORD || DEFAULT_ADMIN_PASSWORD;
      u.passwordHash = bcrypt.hashSync(pw, 10);
      u.mustChangePassword = pw === DEFAULT_ADMIN_PASSWORD; // 重置成默认密码则提示尽快改密
      u.disabled = false;
      delete (u as any).resetPassword;
      delete (u as any).reset_password;
      console.log(`[store] 已重置用户 '${u.username}' 的密码（resetPassword 标记，密码=PANEL_ADMIN_PASSWORD 或默认 wechat）`);
    }
  }
  persist();
}

// ---------- 全局设置 ----------
export function getSettings(): Settings {
  return data.settings || (data.settings = {});
}

export function getDesktopDark(): boolean {
  return !!getSettings().desktopDark;
}

export function setDesktopDark(v: boolean) {
  getSettings().desktopDark = !!v;
  persist();
}

// ---------- 用户 ----------
export function publicUser(u: User) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    disabled: u.disabled,
    createdAt: u.createdAt,
    allowedInstances: u.role === 'admin' ? [] : u.allowedInstances,
    mustChangePassword: !!u.mustChangePassword,
  };
}

export function findByUsername(username: string) {
  return data.users.find((u) => u.username.toLowerCase() === username.toLowerCase());
}

export function findById(id: string) {
  return data.users.find((u) => u.id === id);
}

export function listUsers() {
  return data.users
    .slice()
    .sort((a, b) => (a.role === b.role ? a.createdAt.localeCompare(b.createdAt) : a.role === 'admin' ? -1 : 1))
    .map(publicUser);
}

export function verifyPassword(u: User, password: string) {
  return bcrypt.compareSync(password, u.passwordHash);
}

export function createSub(username: string, password: string, allowedInstances: string[] = []) {
  if (findByUsername(username)) throw new Error('用户名已存在');
  const u = makeUser(username, password, 'sub');
  u.allowedInstances = sanitizeInstanceIds(allowedInstances);
  data.users.push(u);
  persist();
  return publicUser(u);
}

export function setDisabled(id: string, disabled: boolean) {
  const u = findById(id);
  if (!u) throw new Error('用户不存在');
  if (u.role === 'admin') throw new Error('不能禁用管理员');
  u.disabled = disabled;
  persist();
  return publicUser(u);
}

export function resetPassword(id: string, password: string) {
  const u = findById(id);
  if (!u) throw new Error('用户不存在');
  u.passwordHash = bcrypt.hashSync(password, 10);
  u.mustChangePassword = false; // 改过密就不再提示
  persist();
  return publicUser(u);
}

export function deleteUser(id: string) {
  const u = findById(id);
  if (!u) throw new Error('用户不存在');
  if (u.role === 'admin') throw new Error('不能删除管理员');
  data.users = data.users.filter((x) => x.id !== id);
  persist();
}

// 改用户名（登录名）。格式校验在路由层；这里只查重并写入。会话以 userId 为准，改名后无需重新登录。
export function renameUser(id: string, newUsername: string) {
  const u = findById(id);
  if (!u) throw new Error('用户不存在');
  const name = String(newUsername || '').trim();
  const existing = findByUsername(name);
  if (existing && existing.id !== id) throw new Error('用户名已存在');
  u.username = name;
  persist();
  return publicUser(u);
}

// 设置某账户可访问的实例（账户侧编辑）
export function setUserInstances(id: string, instanceIds: string[]) {
  const u = findById(id);
  if (!u) throw new Error('用户不存在');
  if (u.role !== 'admin') u.allowedInstances = sanitizeInstanceIds(instanceIds);
  persist();
  return publicUser(u);
}

// ---------- 实例 ----------
function sanitizeInstanceIds(ids: string[]): string[] {
  const valid = new Set(data.instances.map((i) => i.id));
  return [...new Set((ids || []).filter((x) => valid.has(x)))];
}

export function publicInstance(i: Instance) {
  return {
    id: i.id,
    name: i.name,
    appType: instanceAppType(i), // 老实例无字段时回退 wechat
    icon: i.icon,
    createdAt: i.createdAt,
    createdBy: i.createdBy,
    memSoftLimitMB: i.memSoftLimitMB,
    memHardLimitMB: i.memHardLimitMB,
    wxid: i.wxid ?? null,
    agentEnabled: i.agentEnabled === true,
    defaultProfileId: i.defaultProfileId ?? null,
  };
}

// 设置/清除某实例的 mem 安全阀。传 null 表示恢复默认（从对象上删字段）。
// 校验：正整数；soft < hard；上限 20480 MiB（20 GiB）。
export function setInstanceMemLimits(
  id: string,
  softMB: number | null,
  hardMB: number | null,
) {
  const inst = findInstance(id);
  if (!inst) throw new Error('实例不存在');
  const norm = (v: number | null): number | undefined => {
    if (v == null) return undefined;
    if (!Number.isFinite(v) || !Number.isInteger(v) || v < 1 || v > 20480) {
      throw new Error('阈值需为 1-20480 之间的整数（MiB）');
    }
    return v;
  };
  const s = norm(softMB);
  const h = norm(hardMB);
  if (s != null && h != null && s >= h) throw new Error('soft 阈值需小于 hard 阈值');
  inst.memSoftLimitMB = s;
  inst.memHardLimitMB = h;
  persist();
  return publicInstance(inst);
}

// 绑定/清除实例的微信账号（wxid，不带目录后缀）。
// 只负责持久化；账号是否存在由调用方先用 msgdb accounts 探测确认。
export function setInstanceWxid(id: string, wxid: string | null) {
  const inst = findInstance(id);
  if (!inst) throw new Error('实例不存在');
  const v = (wxid ?? '').trim();
  if (!v) {
    delete inst.wxid;
  } else {
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(v)) throw new Error('wxid 格式不合法');
    inst.wxid = v;
  }
  persist();
  return publicInstance(inst);
}

export function setInstanceAgentEnabled(id: string, enabled: boolean) {
  const inst = findInstance(id);
  if (!inst) throw new Error('实例不存在');
  if (enabled && !inst.wxid) throw new Error('先绑定实例账号再启用智能体');
  if (enabled) inst.agentEnabled = true;
  else delete inst.agentEnabled;
  persist();
  return publicInstance(inst);
}

export interface InstanceAgentConfig {
  enabled: boolean;
  wxid: string | null;
  profileId: string | null;
  prompt: string | null;
  chats: Record<string, AgentChatConfig>;
}

export function getInstanceAgentConfig(id: string): InstanceAgentConfig {
  const inst = findInstance(id);
  if (!inst) throw new Error('实例不存在');
  return {
    enabled: inst.agentEnabled === true,
    wxid: inst.wxid ?? null,
    profileId: inst.defaultProfileId ?? null,
    prompt: inst.agentPrompt ?? null,
    chats: { ...(inst.agentChats ?? {}) },
  };
}

export function setInstanceAgentPrompt(id: string, prompt: string | null) {
  const inst = findInstance(id);
  if (!inst) throw new Error('实例不存在');
  const v = (prompt ?? '').trim();
  if (!v) {
    delete inst.agentPrompt;
  } else {
    if (v.length > 16 * 1024) throw new Error('提示词不能超过 16 KB');
    inst.agentPrompt = v;
  }
  persist();
  return publicInstance(inst);
}

export function setInstanceAgentChat(
  id: string,
  username: string,
  patch: Partial<Omit<AgentChatConfig, 'mode'>> & { mode?: AgentChatMode },
) {
  const inst = findInstance(id);
  if (!inst) throw new Error('实例不存在');
  const user = (username ?? '').trim();
  if (!user || user.length > 256 || /[\u0000-\u001f\u007f]/.test(user)) throw new Error('username 不合法');
  const prev = inst.agentChats?.[user];
  const mode = patch.mode ?? prev?.mode ?? 'off';
  if (mode !== 'off' && mode !== 'observe' && mode !== 'auto') throw new Error('模式只能是 off / observe / auto');
  const next: AgentChatConfig = { mode };

  const keywords = patch.keywords ?? prev?.keywords;
  if (keywords !== undefined) {
    if (!Array.isArray(keywords) || keywords.length > 20) throw new Error('关键词最多 20 个');
    const cleaned: string[] = [];
    for (const raw of keywords) {
      if (typeof raw !== 'string') throw new Error('关键词必须是字符串');
      const word = raw.trim();
      if (word.length < 2 || word.length > 32) throw new Error('关键词长度需为 2-32 个字符');
      if (!cleaned.includes(word)) cleaned.push(word);
    }
    if (cleaned.length) next.keywords = cleaned;
  }

  const prompt = patch.promptOverride ?? prev?.promptOverride;
  if (prompt !== undefined) {
    const v = prompt.trim();
    if (v.length > 16 * 1024) throw new Error('会话提示词不能超过 16 KB');
    if (v) next.promptOverride = v;
  }

  const model = patch.model ?? prev?.model;
  if (model !== undefined) {
    const v = model.trim();
    if (v.length > 128 || /[\u0000-\u001f\u007f]/.test(v)) throw new Error('模型名不合法');
    if (v) next.model = v;
  }

  const cooldown = patch.cooldownSec ?? prev?.cooldownSec;
  if (cooldown !== undefined) {
    if (!Number.isInteger(cooldown) || cooldown < 0 || cooldown > 3600) throw new Error('冷却需为 0-3600 秒');
    if (cooldown) next.cooldownSec = cooldown;
  }

  const allowMedia = patch.allowMedia ?? prev?.allowMedia;
  if (allowMedia === true) next.allowMedia = true;

  const maxSends = patch.maxSendsPerTurn ?? prev?.maxSendsPerTurn;
  if (maxSends !== undefined) {
    if (!Number.isInteger(maxSends) || maxSends < 0 || maxSends > 10) throw new Error('每轮发送数需为 0-10（0 = 不限）');
    if (maxSends !== 1) next.maxSendsPerTurn = maxSends;
  }

  const sparse = Object.keys(next).some((key) => key !== 'mode') || next.mode !== 'off';
  if (!inst.agentChats) inst.agentChats = {};
  if (sparse) inst.agentChats[user] = next;
  else delete inst.agentChats[user];
  if (inst.agentChats && Object.keys(inst.agentChats).length === 0) delete inst.agentChats;
  persist();
  return { instance: publicInstance(inst), chat: sparse ? next : null };
}

export const DEFAULT_AGENT_PROFILE: AgentProfile = {
  id: 'default',
  name: '默认（OpenCode）',
  image: '',
  acpCommand: '',
  model: '',
  mounts: [],
  preinstall: [],
};

function ensureSettings(): Settings {
  if (!data.settings) data.settings = {};
  return data.settings;
}

export function listAgentProfiles(): AgentProfile[] {
  return [DEFAULT_AGENT_PROFILE, ...(ensureSettings().agentProfiles ?? [])];
}

export function getAgentProfile(id?: string | null): AgentProfile {
  if (!id || id === DEFAULT_AGENT_PROFILE.id) return DEFAULT_AGENT_PROFILE;
  return listAgentProfiles().find((p) => p.id === id) ?? DEFAULT_AGENT_PROFILE;
}

export function normalizeMounts(raw: unknown): AgentMount[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 10) throw new Error('目录映射最多 10 条');
  const seen = new Set<string>();
  const out: AgentMount[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new Error('目录映射格式不合法');
    const hostPath = String((item as any).hostPath ?? '').trim();
    const containerPath = String((item as any).containerPath ?? '').trim();
    const readOnly = (item as any).readOnly !== false;
    if (!hostPath.startsWith('/') || hostPath.includes(':') || hostPath.split('/').includes('..')) throw new Error('宿主路径必须是绝对路径且不能包含冒号');
    if (!containerPath.startsWith('/') || containerPath.includes(':') || containerPath.split('/').includes('..')) throw new Error('容器路径必须是绝对路径且不能包含冒号');
    if (containerPath === '/' || containerPath === '/home/agent' || containerPath === '/tmp') throw new Error('容器路径不能覆盖根目录、家目录或 /tmp');
    if (['/', '/proc', '/sys', '/dev', '/boot', '/run', '/var/lib/docker'].some((p) => hostPath === p || hostPath.startsWith(`${p}/`))) {
      throw new Error('宿主路径在禁止列表里');
    }
    if (hostPath.endsWith('docker.sock')) throw new Error('不能挂载 docker.sock');
    if (seen.has(containerPath)) throw new Error('容器路径重复');
    seen.add(containerPath);
    out.push({ hostPath, containerPath, readOnly });
  }
  return out;
}

export function normalizePreinstall(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 20) throw new Error('预装命令最多 20 条');
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('预装命令必须是字符串');
    const line = item.trim();
    if (!line) continue;
    if (line.length > 500 || line.includes('\u0000')) throw new Error('预装命令不合法');
    out.push(line);
  }
  return out;
}

export function saveAgentProfile(input: { id?: string; name?: string; image?: string; acpCommand?: string; model?: string; mounts?: unknown; preinstall?: unknown }): AgentProfile {
  const name = (input.name ?? '').trim();
  if (!name || name.length > 40) throw new Error('档案名称需为 1-40 个字符');
  const image = (input.image ?? '').trim();
  const acpCommand = (input.acpCommand ?? '').trim();
  const model = (input.model ?? '').trim();
  if (image.length > 200 || /[\u0000-\u001f\u007f]/.test(image)) throw new Error('镜像名不合法');
  if (acpCommand.length > 500 || /[\u0000-\u001f\u007f]/.test(acpCommand)) throw new Error('启动命令不合法');
  if (model.length > 128 || /[\u0000-\u001f\u007f]/.test(model)) throw new Error('模型名不合法');

  const settings = ensureSettings();
  const list = settings.agentProfiles ?? [];
  let id = (input.id ?? '').trim();
  if (id === DEFAULT_AGENT_PROFILE.id) throw new Error('默认档案不能修改');
  if (id && !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) throw new Error('档案 id 不合法');
  if (!id) {
    do id = `p_${randomUUID().slice(0, 8)}`; while (list.some((p) => p.id === id));
  }
  const profile: AgentProfile = { id, name, image, acpCommand, model, mounts: normalizeMounts(input.mounts), preinstall: normalizePreinstall(input.preinstall) };
  const index = list.findIndex((p) => p.id === id);
  if (index >= 0) list[index] = profile; else list.push(profile);
  settings.agentProfiles = list;
  persist();
  return profile;
}

export function deleteAgentProfile(id: string): void {
  if (id === DEFAULT_AGENT_PROFILE.id) throw new Error('默认档案不能删除');
  const settings = ensureSettings();
  const list = settings.agentProfiles ?? [];
  const next = list.filter((p) => p.id !== id);
  if (next.length === list.length) throw new Error('档案不存在');
  settings.agentProfiles = next;
  for (const inst of data.instances) if (inst.defaultProfileId === id) delete inst.defaultProfileId;
  persist();
}

export function setInstanceAgentProfile(id: string, profileId: string | null) {
  const inst = findInstance(id);
  if (!inst) throw new Error('实例不存在');
  const value = (profileId ?? '').trim();
  if (!value) delete inst.defaultProfileId;
  else {
    if (!listAgentProfiles().some((p) => p.id === value)) throw new Error('档案不存在');
    inst.defaultProfileId = value;
  }
  persist();
  return publicInstance(inst);
}

export function listInstances() {
  return data.instances.slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function findInstance(id: string) {
  return data.instances.find((i) => i.id === id);
}

// 当前用户可见的实例（admin 全部，sub 按 allowedInstances）
export function userInstances(u: User) {
  if (u.role === 'admin') return listInstances();
  const allowed = new Set(u.allowedInstances);
  return listInstances().filter((i) => allowed.has(i.id));
}

export function userCanAccess(u: User, instanceId: string) {
  if (u.role === 'admin') return !!findInstance(instanceId);
  return u.allowedInstances.includes(instanceId) && !!findInstance(instanceId);
}

// 复用旧卷时：从 woc-data-<id> 解析回 id，让新实例的 containerName / volumeName 都对齐旧卷的
// id（避免出现"卷叫 woc-data-abc，但实例 id 是 def"这种命名错配）。若旧 id 与现存实例冲突或卷名
// 非标准前缀，则退回新生成 id，仅卷名指向旧卷。
function parseIdFromVolume(volumeName: string): string | null {
  const m = /^woc-data-([0-9a-f]{10})$/.exec(volumeName);
  return m ? m[1] : null;
}

// 名称留空时自动命名：「微信 1」「微信 2」……取第一个没被占用的编号
function autoInstanceName(type: AppType): string {
  const used = new Set(data.instances.map((i) => i.name));
  for (let n = 1; ; n++) {
    const name = `${APP_LABELS[type]} ${n}`;
    if (!used.has(name)) return name;
  }
}

export function createInstance(
  name: string,
  createdBy: string,
  allowedUserIds: string[] = [],
  reuseVolumeName?: string,
  appType: AppType = 'wechat',
) {
  const type: AppType = APP_TYPES.includes(appType) ? appType : 'wechat';
  let id = randomBytes(5).toString('hex'); // 10 hex chars
  let volumeName = `woc-data-${id}`;
  if (reuseVolumeName) {
    const reusedId = parseIdFromVolume(reuseVolumeName);
    if (reusedId && !findInstance(reusedId)) {
      id = reusedId;
    }
    volumeName = reuseVolumeName; // 始终指向旧卷（即便 id 是新生成的）
  }
  const inst: Instance = {
    id,
    name: name.trim() || autoInstanceName(type),
    appType: type,
    containerName: `woc-wx-${id}`,
    volumeName,
    kasmUser: 'woc',
    // 用 hex（仅 0-9a-f）：容器内 init 脚本以 `openssl passwd -apr1 ${PASSWORD}` 未加引号方式生成 .htpasswd，
    // base64url 可能含前导 '-' 而被 openssl 当作命令行选项，导致密码哈希为空、所有鉴权失败。hex 不含任何 shell 特殊字符。
    kasmPassword: randomBytes(24).toString('hex'),
    createdAt: new Date().toISOString(),
    createdBy,
  };
  data.instances.push(inst);
  // 把访问权限写到选中的账户上
  for (const uid of allowedUserIds || []) {
    const u = findById(uid);
    if (u && u.role !== 'admin' && !u.allowedInstances.includes(id)) {
      u.allowedInstances.push(id);
    }
  }
  persist();
  return inst;
}

export function renameInstance(id: string, name: string) {
  const inst = findInstance(id);
  if (!inst) throw new Error('实例不存在');
  const n = (name || '').trim();
  if (!n || n.length > 30) throw new Error('实例名称为 1-30 个字符');
  inst.name = n;
  persist();
  return publicInstance(inst);
}

// 设置/清除实例自定义图标。传空 → 恢复按 appType 的默认图标。
// 仅允许 builtin:<key> 或 data:image/...（裁剪后约 128px，限 ~225KB，防滥用撑大 accounts.json）。
export function setInstanceIcon(id: string, icon: string | null) {
  const inst = findInstance(id);
  if (!inst) throw new Error('实例不存在');
  const v = (icon ?? '').trim();
  if (!v) {
    delete inst.icon;
  } else if (/^builtin:[a-z0-9_-]{1,32}$/.test(v) || (v.startsWith('data:image/') && v.length <= 300000)) {
    inst.icon = v;
  } else {
    throw new Error('图标格式不合法或过大');
  }
  persist();
  return publicInstance(inst);
}

// 记下 / 清除「容器没建成」的原因（见 Instance.createError）。实例已被删掉时静默忽略（后台创建与删除可能前后脚）。
export function setInstanceCreateError(id: string, err: { summary: string; advice?: string } | null) {
  const inst = findInstance(id);
  if (!inst) return;
  if (err) {
    inst.createError = err.summary.slice(0, 500);
    inst.createErrorHint = (err.advice || '').slice(0, 1000) || undefined;
    inst.createErrorAt = new Date().toISOString();
  } else {
    if (inst.createError === undefined) return;
    delete inst.createError;
    delete inst.createErrorHint;
    delete inst.createErrorAt;
  }
  persist();
}

export function removeInstance(id: string) {
  const inst = findInstance(id);
  if (!inst) throw new Error('实例不存在');
  data.instances = data.instances.filter((i) => i.id !== id);
  // 从所有账户的可访问列表里移除
  for (const u of data.users) {
    u.allowedInstances = u.allowedInstances.filter((x) => x !== id);
  }
  persist();
  return inst;
}

// 设置某实例可被哪些账户访问（实例侧编辑）
export function setInstanceUsers(id: string, userIds: string[]) {
  const inst = findInstance(id);
  if (!inst) throw new Error('实例不存在');
  const allow = new Set(userIds || []);
  for (const u of data.users) {
    if (u.role === 'admin') continue;
    const has = u.allowedInstances.includes(id);
    if (allow.has(u.id) && !has) u.allowedInstances.push(id);
    if (!allow.has(u.id) && has) u.allowedInstances = u.allowedInstances.filter((x) => x !== id);
  }
  persist();
  return inst;
}

// 已登记一个实例（迁移用：复用旧 ./data 卷）。返回是否新建。
export function registerExistingInstance(opts: {
  name: string;
  containerName: string;
  volumeName: string;
  kasmUser: string;
  kasmPassword: string;
  createdBy: string;
}) {
  const id = randomBytes(5).toString('hex');
  const inst: Instance = { id, createdAt: new Date().toISOString(), ...opts };
  data.instances.push(inst);
  persist();
  return inst;
}
