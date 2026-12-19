import type { ListPage } from './page';

export interface CredentialSlot {
  slot: number;
  enabled: boolean;
  version: string;
  verifiedAt: string;
  requiresReplacement?: true;
}

export interface CredentialPool {
  environment: string;
  model: string;
  revision: number;
  paused: boolean;
  enabledCount: number;
  items: CredentialSlot[];
}

export type CredentialChange =
  | { action: 'verify' | 'add'; revision: number; key: string }
  | { action: 'replace'; revision: number; slot: number; key: string }
  | { action: 'disable' | 'enable'; revision: number; slot: number };

export interface CredentialReceipt {
  operationKey: string;
  actorId: string;
  action: string;
  slot: number | null;
  state: 'validating' | 'verified' | 'applied' | 'rejected' | 'unknown';
  reason: string | null;
  revision: number;
  createdAt: string;
  finishedAt: string | null;
}

export type CredentialAudit = ListPage<CredentialReceipt>;

export interface PendingCredentialChange {
  key: string;
  change: CredentialChange;
  inFlight: boolean;
}

export const credentialActionLabels: Record<string, string> = {
  verify: '验证候选', add: '添加密钥', replace: '替换密钥', disable: '停用密钥', enable: '验证并启用',
};
export const credentialStateLabels: Record<string, string> = {
  validating: '验证中', verified: '验证通过', applied: '已生效', rejected: '已拒绝', unknown: '结果未知',
};
export const credentialReasonLabels: Record<string, string> = {
  configuration_conflict: '配置已变更，请刷新后重新操作。',
  duplicate_credential: '该密钥已经存在，请使用原槽位。',
  credentials_rejected: '模型平台拒绝该密钥，当前配置已保留。',
  credential_provider_changed: '此槽位需要替换为华为云 MaaS 密钥。',
  provider_limit: '模型平台限流，请稍后明确发起新验证。',
  provider_rejected: '模型平台拒绝验证，当前配置已保留。',
  invalid_answer: '模型验证未返回有效答案，当前配置已保留。',
  outcome_unknown: '验证结果未知，请核对当前配置和操作记录；不会自动重新调用模型。',
  capacity_limit: '该密钥正在使用，请稍后重试。',
  budget_limit: '项目今日模型预算不足。',
  unavailable: '模型服务或凭据配置暂时不可用。',
  slot_not_found: '槽位不存在，请刷新配置。',
  pool_full: '当前环境已达到槽位上限。',
};
