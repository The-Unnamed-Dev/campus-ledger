import { pathToFileURL } from 'node:url';
import mariadb from 'mariadb';

/** Admin-only activation prerequisite. Runtime users never read mysql.*. */
export async function verifyEngagementRoles(query, user, host) {
  if (!user || !host) throw new Error('必须指定运行时 MySQL 账号及其授权 Host');
  const account = await query('SELECT COUNT(*) AS n FROM mysql.user WHERE User=? AND Host=?', [user, host]);
  const mandatory = await query('SELECT @@mandatory_roles AS roles');
  const assigned = await query('SELECT COUNT(*) AS n FROM mysql.role_edges WHERE TO_USER=? AND TO_HOST=?', [user, host]);
  if (BigInt(account[0]?.n ?? -1) !== 1n || mandatory[0]?.roles !== '' || BigInt(assigned[0]?.n ?? -1) !== 0n) {
    throw new Error('ENGAGEMENT_ROLE_CHECK_FAILED：存在强制或已分配角色，禁止激活');
  }
  return { assignedRoles: 0, mandatoryRoles: 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let connection;
  try {
    const address = new URL(process.env.MIGRATION_DATABASE_URL ?? '');
    if (address.protocol !== 'mysql:') throw new Error();
    connection = await mariadb.createConnection({ host: address.hostname, port: Number(address.port || 3306),
      user: decodeURIComponent(address.username), password: decodeURIComponent(address.password),
      database: decodeURIComponent(address.pathname.slice(1)), connectTimeout: 5000, socketTimeout: 10000 });
    await verifyEngagementRoles((sql, params) => connection.query(sql, params),
      process.env.ENGAGEMENT_RUNTIME_USER, process.env.ENGAGEMENT_RUNTIME_HOST);
    console.log('ENGAGEMENT_ROLE_CHECK_PASSED assignedRoles=0 mandatoryRoles=0');
  } catch {
    console.error('ENGAGEMENT_ROLE_CHECK_FAILED：核对管理连接、运行时账号与角色授权，禁止激活');
    process.exitCode = 1;
  } finally { await connection?.end(); }
}
