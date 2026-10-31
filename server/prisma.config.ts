import 'dotenv/config';
import { defineConfig } from 'prisma/config';

/**
 * Prisma 7 的配置入口。
 *
 * 连接串在这里声明，但运行时真正建连接的是应用代码里的 driver adapter
 * （见 src/prisma/prisma.service.ts）——Prisma 7 不再自带数据库驱动。
 *
 * generate / validate / format 只处理 schema，不需要连接目标，因此允许没有 DATABASE_URL；
 * 其余命令（migrate / db pull / studio 等）必须有连接串，缺失时在这里直接报错。
 * 若放任空串过去，CI 里忘配变量时得到的是一个看不出根因的连接失败。
 */
const COMMANDS_WITHOUT_DATABASE = new Set(['generate', 'validate', 'format']);

function currentCommand(): string | undefined {
  // prisma CLI 的调用形如 `prisma migrate deploy --schema=...`，
  // 第一个不以 - 开头的参数即命令名。
  return process.argv.slice(2).find((arg) => !arg.startsWith('-'));
}

const databaseUrl = process.env['DATABASE_URL'] ?? '';
const command = currentCommand();

if (command !== undefined && !COMMANDS_WITHOUT_DATABASE.has(command) && databaseUrl.trim() === '') {
  throw new Error(
    `DATABASE_URL 未设置：prisma ${command} 需要连接数据库。` +
      ' 请按 server/.env.example 在本地 .env 中配置，或在 CI 中以环境变量注入；' +
      '真实连接串不得写入仓库。',
  );
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: databaseUrl,
    shadowDatabaseUrl: process.env['SHADOW_DATABASE_URL'],
  },
});
