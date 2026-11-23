import { AuthProblem } from './auth-error.js';
import type { AuthTransaction } from './auth-store.js';

export async function requireAdmin(tx: AuthTransaction, userId: string): Promise<void> {
  const actor = await tx.user.findUnique({ where: { id: userId }, select: { role: true } });
  if (actor?.role !== 'admin') throw new AuthProblem('ADMIN_REQUIRED');
}
