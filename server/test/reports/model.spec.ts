import { HttpException } from '@nestjs/common';
import {
  buildReportModel, formatSharePercent, REPORT_CONTENT_TYPES, REPORT_LIMITS, reportFilename, reportRowCount,
  type ReportCategorySection,
} from '../../src/reports/report-model.js';
import { parseReportQuery } from '../../src/reports/report-query.js';

const zero = { income: '0.00', expense: '0.00', balance: '0.00' };
const monthQuery = parseReportQuery('/reports/statistics?format=xlsx&period=month&year=2026&month=12');
const yearQuery = parseReportQuery('/reports/statistics?format=xlsx&period=year&year=2026');
const monthPdfQuery = parseReportQuery('/reports/statistics?format=pdf&period=month&year=2026&month=12');

function statistics(query = monthQuery, overrides: Partial<{ totals: typeof zero; trend: unknown[] }> = {}) {
  return {
    period: query.period,
    year: query.year,
    ...(query.period === 'month' ? { month: query.month } : {}),
    start: query.start,
    endInclusive: query.endInclusive,
    totals: overrides.totals ?? zero,
    trend: (overrides.trend ?? query.buckets.map((bucket) => ({ bucket, ...zero }))) as never,
  } as never;
}

const emptySections = (): ReportCategorySection[] => [
  { direction: 'income', total: '0.00', categories: [] },
  { direction: 'expense', total: '0.00', categories: [] },
];

describe('报表模型', () => {
  it('文件名按周期与格式生成，年度省略月份', () => {
    expect(reportFilename(monthQuery)).toBe('campus-ledger-report-2026-12.xlsx');
    expect(reportFilename(yearQuery)).toBe('campus-ledger-report-2026.xlsx');
    expect(reportFilename(monthPdfQuery)).toBe('campus-ledger-report-2026-12.pdf');
    expect(reportFilename(parseReportQuery('/reports/statistics?format=pdf&period=year&year=2026')))
      .toBe('campus-ledger-report-2026.pdf');
  });

  it('两种格式映射到各自的响应 MIME', () => {
    expect(REPORT_CONTENT_TYPES.xlsx)
      .toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(REPORT_CONTENT_TYPES.pdf).toBe('application/pdf');
  });

  it('占比用整数万分比转两位小数，不经过浮点金额', () => {
    expect(formatSharePercent(0)).toBe('0.00%');
    expect(formatSharePercent(7594)).toBe('75.94%');
    expect(formatSharePercent(9999)).toBe('99.99%');
    expect(formatSharePercent(10000)).toBe('100.00%');
    expect(() => formatSharePercent(10001)).toThrow();
    expect(() => formatSharePercent(1.5)).toThrow();
  });

  it('分类行按收入、支出分组，未分类得到展示名且不携带内部标识', () => {
    const model = buildReportModel(monthQuery, '2026-12-31T00:00:00.000Z', statistics(monthQuery, {
      totals: { income: '1000.00', expense: '26.00', balance: '974.00' },
    }), [
      { direction: 'income', total: '1000.00', categories: [{ name: '工资', amount: '1000.00', shareBps: 10000 }] },
      {
        direction: 'expense', total: '26.00', categories: [
          { name: '餐饮', amount: '10.00', shareBps: 3846 },
          { name: null, amount: '16.00', shareBps: 6153 },
        ],
      },
    ]);
    expect(model.categories).toEqual([
      { direction: 'income', name: '工资', amount: '1000.00', directionTotal: '1000.00', shareBps: 10000 },
      { direction: 'expense', name: '餐饮', amount: '10.00', directionTotal: '26.00', shareBps: 3846 },
      { direction: 'expense', name: '未分类', amount: '16.00', directionTotal: '26.00', shareBps: 6153 },
    ]);
    expect(JSON.stringify(model)).not.toMatch(/categoryId/);
    expect(reportRowCount(model)).toBe(7 + 1 + 3 + 1 + 31);
  });

  it('两种格式共享同一报表模型与行数上限', () => {
    const sections: ReportCategorySection[] = [
      { direction: 'income', total: '1000.00', categories: [{ name: '工资', amount: '1000.00', shareBps: 10000 }] },
      { direction: 'expense', total: '26.00', categories: [{ name: '餐饮', amount: '26.00', shareBps: 10000 }] },
    ];
    const stats = statistics(monthQuery, { totals: { income: '1000.00', expense: '26.00', balance: '974.00' } });
    const xlsx = buildReportModel(monthQuery, '2026-12-31T00:00:00.000Z', stats, sections);
    const pdf = buildReportModel(monthPdfQuery, '2026-12-31T00:00:00.000Z', stats, sections);
    // The model carries no format field: one snapshot describes both files.
    expect(pdf).toEqual(xlsx);
    expect(reportRowCount(pdf)).toBe(reportRowCount(xlsx));
  });

  it('分类合计与汇总不一致时按失败处理', () => {
    expect(() => buildReportModel(monthQuery, '2026-12-31T00:00:00.000Z', statistics(), [
      { direction: 'income', total: '0.01', categories: [] },
      { direction: 'expense', total: '0.00', categories: [] },
    ])).toThrow('Report category total does not match the summary');
  });

  it('缺少方向或重复方向时按失败处理', () => {
    expect(() => buildReportModel(monthQuery, '2026-12-31T00:00:00.000Z', statistics(), [
      { direction: 'expense', total: '0.00', categories: [] },
    ])).toThrow('Missing report category direction');
    expect(() => buildReportModel(monthQuery, '2026-12-31T00:00:00.000Z', statistics(), [
      { direction: 'income', total: '0.00', categories: [] },
      { direction: 'income', total: '0.00', categories: [] },
    ])).toThrow('Duplicate report category direction');
  });

  it('周期或趋势节点不匹配时按失败处理，不补伪造数据', () => {
    expect(() => buildReportModel(monthQuery, '2026-12-31T00:00:00.000Z',
      statistics(monthQuery, { trend: [] }), emptySections())).toThrow();
    expect(() => buildReportModel(monthQuery, '2026-12-31T00:00:00.000Z',
      statistics(monthQuery, { trend: monthQuery.buckets.map((bucket) => ({ bucket: `X${bucket}`, ...zero })) }),
      emptySections())).toThrow('Unexpected report trend bucket');
  });

  it('分类行或报表总行数超过契约上限返回 422', () => {
    const tooMany = Array.from({ length: REPORT_LIMITS.categoryRows + 1 }, (_, index) => ({
      name: `分类${index}`, amount: '0.01', shareBps: 1,
    }));
    let response: unknown;
    try {
      buildReportModel(monthQuery, '2026-12-31T00:00:00.000Z', statistics(monthQuery, {
        totals: { income: '0.00', expense: `${(tooMany.length * 0.01).toFixed(2)}`, balance: '0.00' },
      }), [
        { direction: 'income', total: '0.00', categories: [] },
        { direction: 'expense', total: `${(tooMany.length * 0.01).toFixed(2)}`, categories: tooMany },
      ]);
    } catch (error) {
      response = error instanceof HttpException ? error.getResponse() : undefined;
    }
    expect(response).toMatchObject({ code: 'REPORT_LIMIT_EXCEEDED' });
  });
});
