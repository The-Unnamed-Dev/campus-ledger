/**
 * 测试环境变量。
 *
 * 这些值只用于让配置校验通过，不指向任何真实数据库：
 * 单元测试里的数据库行为一律用测试替身，真实 MySQL 集成验证由后续迁移任务负责。
 */
process.env['NODE_ENV'] = 'test';
process.env['PORT'] = '3001';
process.env['DATABASE_URL'] = 'mysql://test_user:test_password@127.0.0.1:3306/campus_ledger_test';
