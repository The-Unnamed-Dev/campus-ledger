/**
 * 待确认公告（pending publish）的内存状态机。
 *
 * 为什么需要它：`POST /admin/announcements` 的失败可能是「没写进去」，也可能是
 * 「写进去了但回执没回来」（超时、断网、5xx、429）。后一类情况下如果换一个幂等键重发，
 * 就会产生两条公告。因此：
 *
 * - 待确认公告按**管理员用户 ID** 归档，只有原管理员重新登录才恢复（他人登录看不到）；
 * - 重试必须复用**原来的幂等键与原载荷**；
 * - 只有服务端明确表示「这次请求没成功」（4xx 且非 429）时才丢弃待确认状态。
 *
 * 状态只存在于内存：刷新页面即丢失，此时应查阅发布记录再决定是否重新发布
 * （docs/api/issue-106-announcements.md）。
 */

/** 发布载荷；字段顺序固定，用于比较内容是否相同。 */
export interface PublishPayload {
  audience: 'all';
  title: string;
  body: string;
}

export interface PendingPublish {
  readonly payload: PublishPayload;
  readonly key: string;
}

/** 序列化载荷，作为「内容是否变化」的比较依据。 */
export function fingerprint(payload: PublishPayload): string {
  return JSON.stringify([payload.audience, payload.title, payload.body]);
}

export function payloadOf(title: string, body: string): PublishPayload {
  return { audience: 'all', title, body };
}

export type PrepareOutcome =
  | { kind: 'send'; pending: PendingPublish }
  | { kind: 'conflict'; pending: PendingPublish };

/**
 * 待确认公告表。
 *
 * 每次调用都返回新的 pending 对象还是复用原对象，决定了幂等键是否被保留：
 * 内容相同 → 复用原键；内容不同 → 返回 conflict，调用方必须恢复原内容让用户核对。
 */
export class PendingPublishes {
  private readonly byUser = new Map<string, PendingPublish>();
  private readonly makeKey: () => string;

  constructor(makeKey: () => string) {
    this.makeKey = makeKey;
  }

  /**
   * 为本次提交决定要用的幂等键。
   *
   * - 该管理员没有待确认公告 → 新建一条（新键）；
   * - 有待确认公告且内容一致 → 复用原键（这是重试路径）；
   * - 有待确认公告但内容不同 → conflict：不能用新内容配旧键（服务端会 409），
   *   也不能用新键（可能造成重复公告），只能让用户先核对原内容。
   */
  prepare(userId: string, payload: PublishPayload): PrepareOutcome {
    const existing = this.byUser.get(userId);
    if (existing === undefined) {
      const created: PendingPublish = { payload, key: this.makeKey() };
      this.byUser.set(userId, created);
      return { kind: 'send', pending: created };
    }
    if (fingerprint(existing.payload) !== fingerprint(payload)) {
      return { kind: 'conflict', pending: existing };
    }
    return { kind: 'send', pending: existing };
  }

  /** 服务端已给出确定的回执，待确认状态可以结束。 */
  resolve(userId: string): void {
    this.byUser.delete(userId);
  }

  get(userId: string): PendingPublish | undefined {
    return this.byUser.get(userId);
  }

  has(userId: string): boolean {
    return this.byUser.has(userId);
  }
}

export type FailureDisposition =
  /** 服务端明确未写入：丢弃待确认状态，用户可改内容后重新发布。 */
  | 'discard'
  /** 结果未确认：保留幂等键与原载荷，用原键重试。 */
  | 'retain'
  /** 会话已失效：保留待确认状态（重新登录后恢复），并登出。 */
  | 'sign-out';

/**
 * 判断一次发布失败该怎么处理。
 *
 * 判据来自接口契约：4xx 表示请求被拒绝（没写入），429 表示限流（可能没执行，也可能
 * 在网关层已被处理），5xx 表示服务端结果不明。因此只有「4xx 且非 429」能安全丢弃。
 */
export function classifyFailure(input: { status: number }): FailureDisposition {
  if (input.status === 401 || input.status === 403) return 'sign-out';
  if (input.status === 0) return 'retain'; // 网络中断或超时：连响应都没拿到
  if (input.status >= 400 && input.status < 500 && input.status !== 429) return 'discard';
  return 'retain';
}
