import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// Run the existing App parser unchanged, mocking only its unrelated HTTP transport dependency.
const source = readFileSync(new URL('../../../app/src/engagement/engagement.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const output: Record<string, (value: unknown) => unknown> = {};
runInNewContext(compiled, { exports: output, require: () => ({ ApiError: class extends Error {} }) });

describe('existing App point history compatibility', () => {
  const page = (purpose?: string, reason = 'ai_cost') => ({
    snapshot: { accountVersion: 2, balance: '40', lastSequence: '2' }, nextCursor: null,
    items: [{ id: 'a'.repeat(32), sequence: '2', businessDay: '2026-11-29', createdAt: '2026-11-29T05:00:00.000Z',
      reason, delta: '-10', balanceAfter: '40', ...(purpose && { aiPurpose: purpose }) }],
  });
  test.each([undefined, 'question', 'classification'])('reads old records and optional purpose %s without a new reason enum', purpose => {
    const value = page(purpose);
    expect(output.parsePointPage!(value)).toEqual(value);
  });
  test('the historical parser still rejects a new incompatible reason', () => {
    expect(() => output.parsePointPage!(page('classification', 'ai_classification_cost'))).toThrow();
  });
});
