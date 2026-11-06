export const LEDGER_CAPABILITY = Symbol('LEDGER_CAPABILITY');

export interface LedgerCapability {
  readonly mutationsEnabled: boolean;
}

export function readLedgerCapability(): LedgerCapability {
  return { mutationsEnabled: process.env['LEDGER_MUTATIONS_ENABLED'] === '1' };
}
