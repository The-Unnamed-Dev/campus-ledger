import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import request from 'supertest';
import { pdfText, readPdf } from '../reports/pdf-fixture.mjs';

const id = () => randomBytes(16).toString('hex');
const key = () => randomBytes(24).toString('base64url');
const month = 'format=xlsx&period=month&year=2026&month=12';
const monthPdf = 'format=pdf&period=month&year=2026&month=12';

const binaryParser = (response, callback) => {
  const chunks = [];
  response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
};

function unzip(bytes) {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'ZIP EOCD missing');
  const parts = new Map();
  let offset = bytes.readUInt32LE(end + 16);
  const count = bytes.readUInt16LE(end + 10);
  for (let index = 0; index < count; index += 1) {
    const method = bytes.readUInt16LE(offset + 10);
    const size = bytes.readUInt32LE(offset + 20);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const start = bytes.readUInt32LE(offset + 42);
    const dataStart = start + 30 + bytes.readUInt16LE(start + 26) + bytes.readUInt16LE(start + 28);
    const data = bytes.subarray(dataStart, dataStart + size);
    parts.set(name, method === 8 ? inflateRawSync(data) : Buffer.from(data));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return parts;
}

function text(parts, name) {
  const value = parts.get(name);
  assert.ok(value, `missing ${name}`);
  return value.toString('utf8');
}

function workbook(bytes) {
  const parts = unzip(bytes);
  const summary = text(parts, 'xl/worksheets/sheet1.xml');
  const categories = text(parts, 'xl/worksheets/sheet2.xml');
  const trend = text(parts, 'xl/worksheets/sheet3.xml');
  const sheets = text(parts, 'xl/workbook.xml');
  for (const name of ['汇总', '分类', '趋势']) assert.ok(sheets.includes(`name="${name}"`), `missing sheet ${name}`);
  const cells = categories.match(/<c [^>]*>/g) ?? [];
  assert.ok(cells.length > 0);
  assert.ok(cells.every((cell) => cell.includes('t="inlineStr"')), 'category sheet must be text-only');
  for (const xml of [summary, categories, trend]) {
    assert.ok(!/<f[\s>]/.test(xml), 'formula must never be emitted');
    assert.ok(!/<hyperlink[\s>]/.test(xml), 'hyperlink must never be emitted');
  }
  for (const value of parts.values()) assert.ok(!value.toString('utf8').includes('TargetMode="External"'));
  return { parts, summary, categories, trend };
}

/**
 * Real MySQL, real sessions, real worker-generated XLSX for #78.
 * Uses dedicated accounts so earlier ledger/statistics mutations cannot
 * change the expected totals.
 */
export async function reportExportChecks({ app, prisma, instance, database, users, password, check }) {
  const owner = { id: id(), account: `report_owner_${id().slice(0, 8)}`, passwordHash: users[0].passwordHash };
  const other = { id: id(), account: `report_other_${id().slice(0, 8)}`, passwordHash: users[0].passwordHash };
  const snapshotOwner = { id: id(), account: `report_snap_${id().slice(0, 8)}`, passwordHash: users[0].passwordHash };
  const mutationOwner = { id: id(), account: `report_mut_${id().slice(0, 8)}`, passwordHash: users[0].passwordHash };
  const limitOwner = { id: id(), account: `report_limit_${id().slice(0, 8)}`, passwordHash: users[0].passwordHash };
  const failureOwner = { id: id(), account: `report_fail_${id().slice(0, 8)}`, passwordHash: users[0].passwordHash };
  const recheckOwner = { id: id(), account: `report_recheck_${id().slice(0, 8)}`, passwordHash: users[0].passwordHash };
  await prisma.user.createMany({ data: [
    owner, other, snapshotOwner, mutationOwner, limitOwner, failureOwner, recheckOwner,
  ] });

  const login = async (account) => (await request(app.getHttpServer()).post('/auth/login')
    .set('Idempotency-Key', key()).send({ account, password }).expect(200)).body.data.token;
  const ownerToken = await login(owner.account);
  const otherToken = await login(other.account);

  const send = (method, path, body, bearer = ownerToken) => request(app.getHttpServer())[method](path)
    .set('Authorization', `Bearer ${bearer}`).set('Idempotency-Key', key()).send(body);
  const category = async (name, direction, bearer = ownerToken) =>
    (await send('post', '/categories', { name, icon: direction === 'income' ? 'salary' : 'food', direction }, bearer).expect(201)).body.data;
  const entry = async (amount, direction, occurredOn, categoryId, bearer = ownerToken) =>
    (await send('post', '/ledger/entries', { amount, direction, occurredOn, categoryId }, bearer).expect(201)).body.data;
  const report = (query, bearer = ownerToken) => request(app.getHttpServer())
    .get(`/reports/statistics?${query}`).set('Authorization', `Bearer ${bearer}`)
    .buffer(true).parse(binaryParser);
  const reportJson = (query, bearer = ownerToken) => request(app.getHttpServer())
    .get(`/reports/statistics?${query}`).set('Authorization', `Bearer ${bearer}`);

  const salary = await category('工资', 'income');
  const dining = await category('餐饮', 'expense');
  const formula = await category('=SUM(A1)', 'expense');
  const plus = await category('+cmd', 'expense');
  const minus = await category('-1+1', 'expense');
  const at = await category('@cmd', 'expense');
  const foreign = await category('他人餐饮', 'expense', otherToken);
  await entry('1000.00', 'income', '2026-12-01', salary.id);
  await entry('12.30', 'expense', '2026-12-31', dining.id);
  await entry('7.70', 'expense', '2026-12-31', dining.id);
  await entry('5.00', 'expense', '2026-12-15', null);
  await entry('10.00', 'expense', '2026-12-02', formula.id);
  await entry('1.00', 'expense', '2026-12-03', plus.id);
  await entry('2.00', 'expense', '2026-12-04', minus.id);
  await entry('3.00', 'expense', '2026-12-05', at.id);
  await entry('20.00', 'expense', '2026-11-30', null);
  await entry('0.01', 'expense', '2027-01-01', dining.id);
  await entry('9999999999.99', 'expense', '9999-12-31', null);
  await entry('500.00', 'expense', '2026-12-31', foreign.id, otherToken);

  await check('报表导出：真实月度下载含三张表、文本单元格、中文与特殊分类名', async () => {
    const response = await report(month).expect(200);
    assert.equal(response.headers['content-type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(response.headers['content-disposition'], 'attachment; filename="campus-ledger-report-2026-12.xlsx"');
    assert.equal(response.headers['content-length'], String(response.body.length));
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    const file = workbook(response.body);
    assert.match(file.summary, /2026-12-01 至 2026-12-31/);
    assert.match(file.summary, /[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z/);
    for (const value of ['1000.00', '41.00', '959.00']) assert.ok(file.summary.includes(value), value);
    for (const value of ['工资', '餐饮', '=SUM(A1)', '+cmd', '-1+1', '@cmd', '未分类']) {
      assert.ok(file.categories.includes(value), value);
    }
    assert.ok(!file.categories.includes('他人餐饮'), 'foreign category leaked');
    assert.ok(!file.summary.includes('500.00'), 'foreign amount leaked');
    assert.equal(file.trend.match(/<row /g).length, 32);
    console.log('DEMO issue78 report=' + JSON.stringify({ bytes: response.body.length, sheets: 3, totals: '1000.00/41.00/959.00' }));
  });

  await check('PDF 导出：真实月度下载含中文文本、汇总、分类与趋势', async () => {
    const response = await report(monthPdf).expect(200);
    assert.equal(response.headers['content-type'], 'application/pdf');
    assert.equal(response.headers['content-disposition'], 'attachment; filename="campus-ledger-report-2026-12.pdf"');
    assert.equal(response.headers['content-length'], String(response.body.length));
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.body.subarray(0, 5).toString(), '%PDF-');

    const text = pdfText(response.body);
    assert.ok(text.includes('青禾记账统计报表'));
    assert.ok(text.includes('周期：月度 2026-12'));
    assert.ok(text.includes('2026-12-01 至 2026-12-31'));
    for (const value of ['1000.00', '41.00', '959.00']) assert.ok(text.includes(value), value);
    for (const value of ['工资', '餐饮', '=SUM(A1)', '+cmd', '-1+1', '@cmd', '未分类']) {
      assert.ok(text.includes(value), value);
    }
    // Same isolation as xlsx: nothing from the other account reaches the file.
    assert.ok(!text.includes('他人餐饮'), 'foreign category leaked');
    assert.ok(!text.includes('500.00'), 'foreign amount leaked');
    assert.ok(text.includes('业务日'));
    assert.ok(text.includes('第 1 页 / 共'));
    console.log('DEMO issue79 pdf=' + JSON.stringify({
      bytes: response.body.length, pages: readPdf(response.body).pages.length,
    }));
  });

  await check('PDF 导出：年度分桶、9999 极大合计和空周期与 XLSX 口径一致', async () => {
    const yearly = pdfText((await report('format=pdf&period=year&year=2026').expect(200)).body);
    assert.ok(yearly.includes('年度 2026'));
    for (const value of ['1000.00', '61.00', '939.00']) assert.ok(yearly.includes(value), value);
    assert.ok(yearly.includes('2026-11'));
    assert.ok(yearly.includes('2026-12'));
    assert.ok(yearly.includes('月份'));

    const final = pdfText((await report('format=pdf&period=month&year=9999&month=12').expect(200)).body);
    assert.ok(final.includes('9999999999.99'));
    assert.ok(final.includes('未分类'));

    const empty = pdfText((await report('format=pdf&period=month&year=2020&month=2').expect(200)).body);
    assert.ok(empty.includes('0.00'));
    assert.ok(empty.includes('本周期没有分类数据'));
  });

  await check('PDF 导出：两种格式对同一周期给出相同金额文本', async () => {
    const pdf = pdfText((await report(monthPdf).expect(200)).body);
    const xlsx = workbook((await report(month).expect(200)).body);
    for (const value of ['1000.00', '41.00', '959.00']) {
      assert.ok(pdf.includes(value), `pdf missing ${value}`);
      assert.ok(xlsx.summary.includes(value), `xlsx missing ${value}`);
    }
    const pdfCategoryNames = ['工资', '餐饮', '未分类'];
    for (const name of pdfCategoryNames) {
      assert.ok(pdf.includes(name), `pdf missing ${name}`);
      assert.ok(xlsx.categories.includes(name), `xlsx missing ${name}`);
    }
  });

  await check('报表导出：年度分桶、9999 极大合计和空周期', async () => {
    const yearly = workbook((await report('format=xlsx&period=year&year=2026').expect(200)).body);
    assert.ok(yearly.summary.includes('年度 2026'));
    for (const value of ['1000.00', '61.00', '939.00']) assert.ok(yearly.summary.includes(value), value);
    assert.equal(yearly.trend.match(/<row /g).length, 13);
    assert.ok(yearly.trend.includes('2026-11'));
    assert.ok(yearly.trend.includes('2026-12'));

    const final = workbook((await report('format=xlsx&period=month&year=9999&month=12').expect(200)).body);
    assert.ok(final.summary.includes('9999999999.99'));
    assert.ok(final.categories.includes('未分类'));

    const empty = workbook((await report('format=xlsx&period=month&year=2020&month=2').expect(200)).body);
    for (const value of ['0.00']) assert.ok(empty.summary.includes(value));
    assert.equal(empty.trend.match(/<row /g).length, 30);
    assert.equal(empty.categories.match(/<row /g).length, 1);
  });

  await check('报表导出：已保存的 Excel 转义字样与 XML 非字符按原文导出', async () => {
    const name = '分类_x0041_\uFFFE\uFFFF';
    const special = await category(name, 'expense');
    assert.equal(special.name, name);
    await entry('1.00', 'expense', '2027-02-01', special.id);
    const file = workbook((await report('format=xlsx&period=month&year=2027&month=2').expect(200)).body);
    assert.ok(file.categories.includes('分类_x005F_x0041__xFFFE__xFFFF_'));
  });

  await check('报表导出：同一快照读取趋势与分类，并发提交只在新请求可见', async () => {
    const snapshotToken = await login(snapshotOwner.account);
    const snapshotCategory = await category('快照餐饮', 'expense', snapshotToken);
    const snapshotEntry = await entry('12.30', 'expense', '2026-12-31', snapshotCategory.id, snapshotToken);
    const original = prisma.$transaction.bind(prisma);
    let ledgerReads = 0;
    prisma.$transaction = (work, options) => original((tx) => work(new Proxy(tx, {
      get(target, property) {
        if (property !== '$queryRaw') return Reflect.get(target, property);
        return async (...args) => {
          const rows = await target.$queryRaw(...args);
          if (String(args[0]?.sql ?? '').includes('FROM ledger_entries')) {
            ledgerReads += 1;
            if (ledgerReads === 1) {
              await instance.query(database, 'UPDATE ledger_entries SET amount_minor = amount_minor + 100 WHERE id = ?',
                [snapshotEntry.id]);
            }
          }
          return rows;
        };
      },
    })), options);
    let snapshot;
    try {
      snapshot = workbook((await report(month, snapshotToken).expect(200)).body);
    } finally {
      prisma.$transaction = original;
    }
    assert.equal(ledgerReads, 2);
    assert.ok(snapshot.summary.includes('12.30'));
    assert.ok(!snapshot.summary.includes('13.30'));
    const fresh = workbook((await report(month, snapshotToken).expect(200)).body);
    assert.ok(fresh.summary.includes('13.30'));
  });

  await check('报表导出：编辑与删除账目后，新请求反映活动数据', async () => {
    const mutationToken = await login(mutationOwner.account);
    const mutationCategory = await category('修改餐饮', 'expense', mutationToken);
    const editable = await entry('12.30', 'expense', '2026-12-31', mutationCategory.id, mutationToken);
    const removable = await entry('7.70', 'expense', '2026-12-31', mutationCategory.id, mutationToken);
    assert.ok(workbook((await report(month, mutationToken).expect(200)).body).summary.includes('20.00'));
    await send('patch', `/categories/${mutationCategory.id}`, { name: '修改饮食' }, mutationToken).expect(200);
    const renamed = workbook((await report(month, mutationToken).expect(200)).body);
    assert.ok(renamed.categories.includes('修改饮食'));
    assert.ok(!renamed.categories.includes('修改餐饮'));
    await send('patch', `/ledger/entries/${editable.id}`, { version: editable.version, amount: '15.30' }, mutationToken).expect(200);
    assert.ok(workbook((await report(month, mutationToken).expect(200)).body).summary.includes('23.00'));
    await request(app.getHttpServer()).delete(`/ledger/entries/${removable.id}`)
      .set('Authorization', `Bearer ${mutationToken}`).set('Idempotency-Key', key())
      .set('X-Ledger-Version', String(removable.version)).expect(200);
    assert.ok(workbook((await report(month, mutationToken).expect(200)).body).summary.includes('15.30'));
  });

  await check('报表导出：分类超过 1000 行明确返回 422，不生成截断文件', async () => {
    const categoryRows = Array.from({ length: 1001 }, (_, index) => ({
      id: id(), userId: limitOwner.id, name: `限_${index}`, icon: 'food', direction: 'expense', isPreset: false,
    }));
    await prisma.category.createMany({ data: categoryRows });
    const now = new Date();
    await prisma.ledgerEntry.createMany({ data: categoryRows.map((row) => ({
      id: id(), userId: limitOwner.id, amountMinor: 100n, direction: 'expense',
      categoryId: row.id, occurredOn: new Date('2026-12-15T00:00:00Z'), createdAt: now, updatedAt: now,
    })) });
    const limitToken = await login(limitOwner.account);
    const response = await reportJson(month, limitToken).expect(422);
    assert.equal(response.body.error.code, 'REPORT_LIMIT_EXCEEDED');
    assert.equal(response.headers['content-disposition'], undefined);
  });

  await check('报表导出：发送前复核数据库失败返回 503，丢弃文件并释放容量', async () => {
    const failureToken = await login(failureOwner.account);
    const failureCategory = await category('复核餐饮', 'expense', failureToken);
    await entry('1.00', 'expense', '2026-12-31', failureCategory.id, failureToken);
    const original = prisma.$transaction.bind(prisma);
    let count = 0;
    prisma.$transaction = async (work, options) => {
      count += 1;
      if (count === 3) {
        return original(async (tx) => {
          // The guard and snapshot succeeded. Fail a real MySQL statement in the send-time recheck.
          await tx.$queryRaw`SELECT id FROM test_missing_report_recheck_table`;
          return work(tx);
        }, options);
      }
      return original(work, options);
    };
    let response;
    try {
      response = await reportJson(month, failureToken).expect(503);
    } finally {
      prisma.$transaction = original;
    }
    assert.equal(count, 3);
    assert.equal(response.body.error.code, 'SERVICE_UNAVAILABLE');
    assert.equal(response.headers['content-disposition'], undefined);
    assert.match(response.headers['content-type'], /^application\/json/);
    assert.equal(response.headers['www-authenticate'], undefined);
    assert.equal((await report(month, failureToken).expect(200)).headers['content-disposition'],
      'attachment; filename="campus-ledger-report-2026-12.xlsx"');
  });

  await check('报表导出：发送前会话撤销返回 401，不发送文件头或字节', async () => {
    const recheckToken = await login(recheckOwner.account);
    const recheckCategory = await category('撤销餐饮', 'expense', recheckToken);
    await entry('1.00', 'expense', '2026-12-31', recheckCategory.id, recheckToken);
    const tokenHash = createHash('sha256').update(recheckToken).digest('hex');
    const original = prisma.$transaction.bind(prisma);
    let count = 0;
    prisma.$transaction = async (work, options) => {
      count += 1;
      const result = await original(work, options);
      if (count === 2) {
        await instance.query(database, 'UPDATE auth_sessions SET revoked_at = NOW(3) WHERE token_hash = ?', [tokenHash]);
      }
      return result;
    };
    let response;
    try {
      response = await reportJson(month, recheckToken).expect(401);
    } finally {
      prisma.$transaction = original;
    }
    assert.equal(count, 3);
    assert.equal(response.body.error.code, 'AUTHENTICATION_FAILED');
    assert.equal(response.headers['content-disposition'], undefined);
  });

  await check('报表导出：真实 SQL 故障返回 503，恢复后重新下载', async () => {
    await instance.query(database, 'RENAME TABLE ledger_entries TO ledger_entries_report_failure');
    try {
      const failure = await reportJson(month).expect(503);
      assert.equal(failure.body.error.code, 'SERVICE_UNAVAILABLE');
      assert.equal(failure.headers['content-disposition'], undefined);
    } finally {
      await instance.query(database, 'RENAME TABLE ledger_entries_report_failure TO ledger_entries');
    }
    await report(month).expect(200);
  });

  await check('报表导出：非法参数、缺失令牌与撤销会话均不生成文件', async () => {
    for (const query of [
      '', 'format=docx&period=month&year=2024&month=2', 'format=PDF&period=month&year=2024&month=2',
      'format=pdf&period=month&year=2024', 'format=pdf&period=year&year=2024&month=2',
      'format=pdf&period=year&year=2024&ownerId=forged', 'format=pdf&period=year&year=2024&format=pdf',
      'format=xlsx&period=month&year=2024',
      'format=xlsx&period=year&year=2024&month=2', 'format=xlsx&period=month&year=2024&month=13',
      'format=xlsx&period=year&year=2024&ownerId=forged', 'format=xlsx&period=year&year=2024&format=xlsx',
    ]) {
      const response = await reportJson(query).expect(400);
      assert.equal(response.body.error.code, 'INVALID_REQUEST');
      assert.equal(response.headers['content-disposition'], undefined);
    }
    await request(app.getHttpServer()).get(`/reports/statistics?${month}`).expect(401);
    await request(app.getHttpServer()).get(`/reports/statistics?${monthPdf}`).expect(401);
    await request(app.getHttpServer()).post('/auth/logout').set('Authorization', `Bearer ${ownerToken}`).expect(200);
    const revoked = await reportJson(month, ownerToken).expect(401);
    assert.equal(revoked.body.error.code, 'AUTHENTICATION_FAILED');
    assert.equal(revoked.headers['content-disposition'], undefined);
    const revokedPdf = await reportJson(monthPdf, ownerToken).expect(401);
    assert.equal(revokedPdf.body.error.code, 'AUTHENTICATION_FAILED');
    assert.equal(revokedPdf.headers['content-disposition'], undefined);
    await request(app.getHttpServer()).head(`/reports/statistics?${month}`)
      .set('Authorization', `Bearer ${otherToken}`).expect(405);
    await request(app.getHttpServer()).head(`/reports/statistics?${monthPdf}`)
      .set('Authorization', `Bearer ${otherToken}`).expect(405);
  });
}
