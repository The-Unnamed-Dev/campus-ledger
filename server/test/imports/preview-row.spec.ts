import { previewRow } from '../../src/imports/import-preview.service.js';

it('异常预览保留后续修正必需的已识别字段，不保存其他原始列', () => {
  const row = previewRow({ kind: 'invalid', source: { sheet: '账单', row: 2 }, normalized: null,
    sourceTime: '2026-01-02T12:30:45+08:00',
    raw: { A: '2026-01-02 12:30:45', C: '商户', F: '0.001', Z: 'extra-private-column' },
    problems: [{ code: 'INVALID_AMOUNT', field: 'amount', cell: 'F2' }] },
  { time: 'A', merchant: 'C', amount: 'F' });
  expect(row).toEqual({ kind: 'invalid', source: { sheet: '账单', row: 2 }, normalized: null,
    problems: [{ code: 'INVALID_AMOUNT', field: 'amount', cell: 'F2' }],
    sourceFields: { time: '2026-01-02 12:30:45', merchant: '商户', amount: '0.001' },
    sourceTime: '2026-01-02T12:30:45+08:00' });
  expect(JSON.stringify(row)).not.toContain('extra-private-column');
});
