/**
 * 实例账号守卫：绑定 wxid 后，定期看探测结果，发现“界面可能换了号”就停下。
 *
 * 只做判断，不做 IO；探测由面板定时调用 `msgdb accounts`。
 * 判断是启发式的：绑定的号目录消失、同 wxid 多目录、或别的号在绑定之后有新的写入/登录，
 * 都算可疑。宁可多停一次，也不要在错误的号上发送。
 */

export interface AccountProbe {
  ok: boolean;
  data_accounts?: Array<{ wxid: string; newest_db_mtime: number }>;
  login_accounts?: Array<{ wxid: string; key_mtime: number | null; dir_mtime: number }>;
}

export type GuardState = 'unbound' | 'ok' | 'suspect';

export interface GuardStatus {
  state: GuardState;
  wxid: string | null;
  reason: string | null;
  since: number | null;
}

interface WatchRecord {
  wxid: string;
  /** 上次检查时间（秒）；只把晚于它的写入/登录当成新活动 */
  checkedAt: number;
  suspect: string | null;
  since: number | null;
}

export class AccountGuard {
  private readonly records = new Map<string, WatchRecord>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** 绑定（人工确认）后重新建立水位，同时清掉可疑状态。 */
  bind(instanceId: string, wxid: string): GuardStatus {
    this.records.set(instanceId, {
      wxid,
      checkedAt: Math.floor(this.now() / 1000),
      suspect: null,
      since: null,
    });
    return this.status(instanceId);
  }

  clear(instanceId: string): void {
    this.records.delete(instanceId);
  }

  status(instanceId: string): GuardStatus {
    const record = this.records.get(instanceId);
    if (!record) return { state: 'unbound', wxid: null, reason: null, since: null };
    if (record.suspect) {
      return { state: 'suspect', wxid: record.wxid, reason: record.suspect, since: record.since };
    }
    return { state: 'ok', wxid: record.wxid, reason: null, since: null };
  }

  /** 观察一次探测结果；可疑状态不会自动恢复，必须人工重新确认。 */
  observe(instanceId: string, probe: AccountProbe): GuardStatus {
    const record = this.records.get(instanceId);
    if (!record) return this.status(instanceId);
    if (record.suspect) return this.status(instanceId);

    const matched = (probe.data_accounts ?? []).filter((a) => a.wxid === record.wxid);
    if (matched.length === 0) return this.mark(instanceId, 'account_not_found');
    if (matched.length > 1) return this.mark(instanceId, 'account_ambiguous');

    const since = record.checkedAt;
    if (since > 0) {
      const otherActive = (probe.data_accounts ?? []).some(
        (a) => a.wxid !== record.wxid && a.newest_db_mtime > since,
      );
      if (otherActive) return this.mark(instanceId, 'other_account_active');
      const newLogin = (probe.login_accounts ?? []).some((l) => {
        if (l.wxid === record.wxid) return false;
        return Math.max(l.key_mtime ?? 0, l.dir_mtime) > since;
      });
      if (newLogin) return this.mark(instanceId, 'new_login');
    }

    record.checkedAt = Math.floor(this.now() / 1000);
    return this.status(instanceId);
  }

  private mark(instanceId: string, reason: string): GuardStatus {
    const record = this.records.get(instanceId);
    if (record && !record.suspect) {
      record.suspect = reason;
      record.since = this.now();
    }
    return this.status(instanceId);
  }
}
