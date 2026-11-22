import { HttpException } from '@nestjs/common';
import { parseReportQuery } from '../../src/reports/report-query.js';

const codeOf = (url: string): unknown => {
  try {
    parseReportQuery(url);
  } catch (error) {
    return error instanceof HttpException ? (error.getResponse() as { code?: string }).code : undefined;
  }
  return 'NO_ERROR';
};

describe('报表导出查询解析', () => {
  it('解析月度与年度白名单，月度接受一位或两位月份', () => {
    expect(parseReportQuery('/reports/statistics?format=xlsx&period=month&year=2024&month=02'))
      .toMatchObject({
        format: 'xlsx', period: 'month', year: 2024, month: 2, granularity: 'day',
        start: '2024-02-01', endInclusive: '2024-02-29',
      });
    expect(parseReportQuery('/reports/statistics?format=xlsx&period=month&year=2024&month=2').buckets).toHaveLength(29);
    const yearly = parseReportQuery('/reports/statistics?format=xlsx&period=year&year=9999');
    expect(yearly).toMatchObject({
      period: 'year', year: 9999, granularity: 'month', start: '9999-01-01', endInclusive: '9999-12-31',
    });
    expect(yearly.buckets).toHaveLength(12);
    expect(yearly).not.toHaveProperty('month');
  });

  it('两种已交付格式共用同一周期解析', () => {
    const pdf = parseReportQuery('/reports/statistics?format=pdf&period=month&year=2024&month=2');
    const xlsx = parseReportQuery('/reports/statistics?format=xlsx&period=month&year=2024&month=2');
    expect(pdf.format).toBe('pdf');
    expect({ ...pdf, format: 'xlsx' }).toEqual(xlsx);
    expect(parseReportQuery('/reports/statistics?format=pdf&period=year&year=2024'))
      .toMatchObject({ format: 'pdf', period: 'year', year: 2024 });
  });

  it('省略年月时按 Asia/Shanghai 取当前周期', () => {
    const shanghaiNewYear = new Date('2026-12-31T16:00:00Z');
    expect(parseReportQuery('/reports/statistics?format=xlsx&period=month', shanghaiNewYear))
      .toMatchObject({ year: 2027, month: 1, start: '2027-01-01', endInclusive: '2027-01-31' });
    expect(parseReportQuery('/reports/statistics?format=xlsx&period=year', shanghaiNewYear))
      .toMatchObject({ year: 2027, start: '2027-01-01', endInclusive: '2027-12-31' });
    expect(parseReportQuery('/reports/statistics?format=pdf&period=month', shanghaiNewYear))
      .toMatchObject({ format: 'pdf', year: 2027, month: 1 });
  });

  it.each([
    '',
    'period=month&year=2024&month=2',
    'format=docx&period=month&year=2024&month=2',
    'format=csv&period=year&year=2024',
    'format=PDF&period=month&year=2024&month=2',
    'format=pdf&period=month&year=2024',
    'format=pdf&period=year&year=2024&month=2',
    'format=pdf&period=month&year=2024&month=13',
    'format=pdf&period=year&year=2024&ownerId=victim',
    'format=pdf&period=year&year=2024&format=pdf',
    'format=XLSX&period=month&year=2024&month=2',
    'format=xlsx&period=week&year=2024',
    'format=xlsx&period=month&year=2024',
    'format=xlsx&period=month&month=2',
    'format=xlsx&period=month&year=0999&month=2',
    'format=xlsx&period=month&year=10000&month=2',
    'format=xlsx&period=month&year=2024&month=13',
    'format=xlsx&period=year&year=2024&month=2',
    'format=xlsx&period=year&year=2024&granularity=day',
    'format=xlsx&period=year&year=2024&ownerId=victim',
    'format=xlsx&period=year&year=2024&userId=victim',
    'format=xlsx&period=year&year=2024&categoryId=victim',
    'format=xlsx&period=year&year=2024&format=xlsx',
    'format=xlsx&period=month&year=2024&month=2&month=3',
    'format=xlsx&period=year&year=2024&__proto__=victim',
    'format=xlsx&period=year&year=2024&year%00=2025',
    'format=&period=year&year=2024',
    'format=%20xlsx&period=year&year=2024',
    'format=%20pdf&period=year&year=2024',
  ])('拒绝非法或歧义查询 %s', (query) => {
    expect(codeOf(`/reports/statistics?${query}`)).toBe('INVALID_REQUEST');
  });

  it('缺失查询串与未知格式一律拒绝', () => {
    expect(codeOf('/reports/statistics')).toBe('INVALID_REQUEST');
    expect(codeOf('/reports/statistics?')).toBe('INVALID_REQUEST');
  });

  it('按 from/to 导出任意区间：不超过一个季度按日分桶', () => {
    const query = parseReportQuery('/reports/statistics?format=xlsx&from=2026-01-01&to=2026-03-31');
    expect(query).toMatchObject({
      period: 'range', granularity: 'day', start: '2026-01-01', endInclusive: '2026-03-31',
    });
    expect(query.buckets).toHaveLength(90);
    expect(query.buckets[0]).toBe('2026-01-01');
    expect(query.buckets[89]).toBe('2026-03-31');
    expect(query).not.toHaveProperty('year');
  });

  it('跨年区间仍按业务日连续分桶', () => {
    const query = parseReportQuery('/reports/statistics?format=pdf&from=2025-12-30&to=2026-01-02');
    expect(query.buckets).toEqual(['2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02']);
  });

  it('长区间按月分桶，覆盖起止月', () => {
    const query = parseReportQuery('/reports/statistics?format=xlsx&from=2025-06-15&to=2026-05-20');
    expect(query.granularity).toBe('month');
    expect(query.start).toBe('2025-06-15');
    expect(query.endInclusive).toBe('2026-05-20');
    expect(query.buckets[0]).toBe('2025-06');
    expect(query.buckets[query.buckets.length - 1]).toBe('2026-05');
    expect(query.buckets).toHaveLength(12);
  });

  it('区间参数必须成对出现，且不能与 period/year/month 混用', () => {
    expect(codeOf('/reports/statistics?format=xlsx&from=2026-01-01')).toBe('INVALID_REQUEST');
    expect(codeOf('/reports/statistics?format=xlsx&to=2026-01-01')).toBe('INVALID_REQUEST');
    expect(codeOf('/reports/statistics?format=xlsx&from=2026-01-01&to=2026-02-01&period=month'))
      .toBe('INVALID_REQUEST');
  });

  it('拒绝倒序、非法日期与超长区间', () => {
    expect(codeOf('/reports/statistics?format=xlsx&from=2026-03-01&to=2026-01-01')).toBe('INVALID_REQUEST');
    expect(codeOf('/reports/statistics?format=xlsx&from=2026-02-30&to=2026-03-01')).toBe('INVALID_REQUEST');
    expect(codeOf('/reports/statistics?format=xlsx&from=2020-01-01&to=2026-01-01')).toBe('REPORT_LIMIT_EXCEEDED');
  });
});
