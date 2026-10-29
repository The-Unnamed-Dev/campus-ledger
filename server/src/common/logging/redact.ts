/**
 * 日志脱敏。
 *
 * spec_01 第 6.5 节与 server/AGENTS.md 第 4.2 节要求：数据库 URL、账号、密码、
 * 邮箱等不得以原文进入日志；原始驱动异常不得未经脱敏直接打印。
 *
 * 这里做的是「擦除」而不是「丢弃」：保留错误结构与堆栈（否则 500 无法排查），
 * 只把其中的凭据片段替换成 ***。验证须覆盖 URL 编码密码与错误链。
 */

/** 按顺序执行：先处理带 scheme 的连接串，再处理裸露的账号@主机。 */
const PATTERNS: readonly (readonly [RegExp, string])[] = [
  // mysql://user:p%40ss@host:3306/db  →  mysql://***@host:3306/db
  [/\b(mysql|mariadb|postgres|postgresql):\/\/[^\s/@]+@/gi, '$1://***@'],
  // password=xxx / sslpassword=xxx / pwd=xxx
  [/\b([A-Za-z_]*(?:password|passwd)|pwd)\s*=\s*[^\s&;,'"]+/gi, '$1=***'],
  // Access denied for user 'root'@'db.internal'
  [/'[^'\s]*'@'[^'\s]*'/g, "'***'@'***'"],
  // Prisma：the provided database credentials for 'root' are not valid
  [/(credentials for\s+)'[^']*'/gi, "$1'***'"],
  // 裸露的 user@host 与邮箱地址
  [/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, '***@***'],
];

export function redactSensitive(input: string): string {
  return PATTERNS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), input);
}
