export const LEDGER_CAPABILITY = Symbol('LEDGER_CAPABILITY');

export interface LedgerCapability {
  readonly mutationsEnabled: boolean;
  readonly installmentsEnabled?: boolean;
}

export function readLedgerCapability(): LedgerCapability {
  const mutationsEnabled = process.env['LEDGER_MUTATIONS_ENABLED'] === '1';
  return { mutationsEnabled, installmentsEnabled: mutationsEnabled && process.env['LEDGER_INSTALLMENTS_ENABLED'] === '1' };
}
