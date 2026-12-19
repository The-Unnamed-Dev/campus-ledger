import { bounded } from '../../scripts/db/command.mjs';

const integrationGroups = ['migration', 'accounts', 'ledger', 'budget', 'import', 'reminders', 'game', 'engagement', 'ai', 'backup'];
const groups = [...integrationGroups, 'lifecycle'];

// 每次建隔离库和核对影子库都可能重放完整迁移链。仅调整测试进程的缺省值，
// 显式配置仍由迁移命令的同一套边界校验，故障注入传入的单次 timeout 仍优先。
export function integrationTimeoutMs(env) {
  return bounded(env.MIGRATION_TIMEOUT_MS, 180000);
}

export function selectSuites(args) {
  if (args.length === 0) return new Set(integrationGroups);
  if (args.length === 1 && args[0] === '--light') return new Set(['migration', 'lifecycle']);
  if (args[0] !== '--groups' || args.length < 2 || args.slice(1).some((group) => !groups.includes(group))) {
    throw new Error(`请选择有效的数据库测试组（--groups <组名> [...]）：${groups.join(', ')}`);
  }
  return new Set(args.slice(1));
}

// 加载所选套件，并保持全量入口原有的迁移、编译、业务检查顺序。
export const migrationStages = [
  ['ai', '小禾托管密钥迁移与恢复', async (ctx) => (await import('./ai-credentials.mjs')).credentialMigrationChecks(ctx)],
  ['backup', '受控备份与账户导出迁移升级和恢复', async (ctx) => (await import('./backup-export.mjs')).backupMigrationChecks(ctx)],
  ['ai', 'AI 分类任务迁移升级和恢复', async (ctx) => (await import('./ai-classification.mjs')).classificationMigrationChecks(ctx)],
  ['ai', '小禾授权迁移升级和恢复', async (ctx) => (await import('./ai.mjs')).aiMigrationChecks(ctx)],
  ['engagement', '导入任务结果迁移恢复', async (ctx) => (await import('./import-task-migration.mjs')).importTaskMigrationChecks(ctx)],
  ['engagement', '积分迁移恢复', async (ctx) => (await import('./engagement-migration.mjs')).engagementMigrationChecks(ctx)],
  ['accounts', '注册迁移恢复', async (ctx) => (await import('./account-failures.mjs')).accountFailureChecks(ctx)],
  ['ledger', '分类迁移恢复', async (ctx) => (await import('./categories.mjs')).categoryMigrationChecks(ctx)],
  ['accounts', '资料迁移恢复', async (ctx) => (await import('./profile-migration.mjs')).profileMigrationChecks(ctx)],
  ['ledger', '账目迁移恢复', async (ctx) => (await import('./ledger.mjs')).ledgerMigrationChecks(ctx)],
  ['budget', '预算迁移恢复', async (ctx) => (await import('./budget-migration.mjs')).budgetMigrationChecks(ctx)],
  ['budget', '计划支出迁移恢复', async (ctx) => (await import('./planned-expense-migration.mjs')).plannedExpenseMigrationChecks(ctx)],
  ['budget', '计划支出：旧版读写与回滚恢复', async (ctx) => (await import('./planned-expense-migration.mjs')).plannedExpenseCompatibilityChecks(ctx)],
  ['import', '导入预览迁移恢复', async (ctx) => (await import('./import-preview-migration.mjs')).importPreviewMigrationChecks(ctx)],
  ['import', '导入确认迁移恢复', async (ctx) => (await import('./import-review-migration.mjs')).importReviewMigrationChecks(ctx)],
  ['import', '导入回执迁移恢复', async (ctx) => (await import('./import-confirm-migration.mjs')).importConfirmMigrationChecks(ctx)],
  ['import', '商户别名迁移恢复', async (ctx) => (await import('./import-alias-migration.mjs')).importAliasMigrationChecks(ctx)],
  ['ledger', '#51 PRD 字段迁移恢复', async (ctx) => (await import('./issue51-prd-fields.mjs')).issue51MigrationChecks(ctx)],
  ['ledger', '分期迁移恢复', async (ctx) => (await import('./ledger-installments.mjs')).installmentMigrationChecks(ctx)],
  ['reminders', '提醒迁移恢复', async (ctx) => (await import('./reminders.mjs')).reminderMigrationChecks(ctx)],
  ['reminders', '提醒条目级推迟迁移恢复', async (ctx) => (await import('./reminders.mjs')).reminderEventDeferralMigrationChecks(ctx)],
  ['reminders', '订阅与计划支出软删除迁移恢复', async (ctx) => (await import('./reminder-soft-delete.mjs')).softDeleteMigrationChecks(ctx)],
  ['game', '青禾校园迁移恢复', async (ctx) => (await import('./game.mjs')).gameMigrationChecks(ctx)],
  ['game', '补建索引迁移恢复', async (ctx) => (await import('./game.mjs')).gameIndexMigrationChecks(ctx)],
];

export const httpStages = [
  ['ai', 'AI 分类模型执行与批次原子结算', async (ctx) => (await import('./ai-classification-execution.mjs')).classificationExecutionChecks(ctx)],
  ['ai', '小禾托管密钥、轮换及管理权限', async (ctx) => (await import('./ai-credentials.mjs')).credentialChecks(ctx)],
  ['backup', '受控备份触发、账户导出、过期清理与隔离恢复', async (ctx) => (await import('./backup-export.mjs')).backupExportChecks(ctx)],
  ['ai', 'AI 分类任务与积分预留恢复', async (ctx) => (await import('./ai-classification.mjs')).classificationChecks(ctx)],
  ['ai', '小禾授权和出站数据', async (ctx) => (await import('./ai.mjs')).aiChecks(ctx)],
  ['ai', '小禾真实问答与原操作恢复', async (ctx) => (await import('./ai-conversation.mjs')).aiConversationChecks(ctx)],
  ['engagement', '签到积分与真实活动', async (ctx) => (await import('./engagement.mjs')).engagementChecks(ctx)],
  ['accounts', '注册', async (ctx) => (await import('./registration.mjs')).registrationChecks(ctx)],
  ['accounts', '直接注册', async (ctx) => (await import('./direct-registration.mjs')).directRegistrationChecks(ctx)],
  ['accounts', '会话', async (ctx) => (await import('./session.mjs')).sessionChecks(ctx)],
  ['accounts', '密码安全', async (ctx) => (await import('./password-security.mjs')).passwordSecurityChecks(ctx)],
  ['accounts', '手机号验证码', async (ctx) => (await import('./phone-auth.mjs')).phoneAuthChecks(ctx)],
  ['accounts', '个人资料', async (ctx) => (await import('./profile.mjs')).profileChecks(ctx)],
  ['accounts', '资料密钥轮换', async (ctx) => (await import('./profile-rotation.mjs')).profileRotationChecks(ctx)],
  ['ledger', '分类', async (ctx) => (await import('./categories.mjs')).categoryChecks(ctx)],
  ['ledger', '分类写入迁移恢复', async (ctx) => (await import('./categories.mjs')).categoryMutationMigrationChecks(ctx)],
  ['ledger', '账目写入', async (ctx) => (await import('./ledger.mjs')).ledgerChecks(ctx)],
  ['ledger', '账单查询与周期统计', async (ctx) => (await import('./ledger-query.mjs')).ledgerQueryChecks(ctx)],
  ['ledger', '账单编辑与删除', async (ctx) => (await import('./ledger-mutations.mjs')).ledgerMutationsChecks(ctx)],
  ['budget', '预算', async (ctx) => (await import('./budgets.mjs')).budgetChecks(ctx)],
  ['budget', '预算连接池', async (ctx) => (await import('./budget-pool.mjs')).budgetPoolChecks(ctx)],
  ['import', '导入预览', async (ctx) => (await import('./import-preview.mjs')).importPreviewChecks(ctx)],
  ['import', '导入确认', async (ctx) => (await import('./import-review.mjs')).importReviewChecks(ctx)],
  ['ledger', '#51 PRD 展示字段与预置分类', async (ctx) => (await import('./issue51-prd-fields.mjs')).issue51PrdChecks(ctx)],
  ['ledger', '分期事务及账单', async (ctx) => (await import('./ledger-installments.mjs')).installmentChecks(ctx)],
  ['reminders', '提醒设置、分组和确认', async (ctx) => (await import('./reminders.mjs')).reminderChecks(ctx)],
  ['reminders', '订阅与计划支出软删除', async (ctx) => (await import('./reminder-soft-delete-http.mjs')).softDeleteHttpChecks(ctx)],
  ['budget', '计划支出：版本、预算占用、转换与提醒', async (ctx) => (await import('./planned-expense-migration.mjs')).plannedExpenseHttpChecks(ctx)],
  ['game', '青禾校园存档与记账建造', async (ctx) => (await import('./game.mjs')).gameChecks(ctx)],
];
