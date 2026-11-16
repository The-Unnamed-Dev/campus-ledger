import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

// 二期候选冒烟清单是发布门禁的执行依据：漏掉一个用户故事、少一列结果或
// 引用一个不存在的 runbook，都会让验收在没人注意的情况下少覆盖一块。
// 这些检查只读仓库内文本，不需要数据库或设备。
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const checklist = resolve(root, 'docs/runbooks/二期候选冒烟清单.md');

const RESULT_VALUES = new Set(['通过', '失败', '阻塞', '延期']);

// 本清单按 US 对照覆盖二期 P0/P1 功能面。EPIC-9/11（602/603/901~903）整体移交第三期，
// US-107/108/505/506/601/604/605/701~704/801 属排除清单，均不在冒烟范围。
const IN_SCOPE = [
  'US-101', 'US-102', 'US-103', 'US-104', 'US-105', 'US-106',
  'US-201', 'US-202', 'US-203', 'US-204', 'US-205', 'US-206', 'US-207',
  'US-301', 'US-302', 'US-303',
  'US-401', 'US-402', 'US-403', 'US-404', 'US-405',
  'US-501', 'US-502', 'US-503',
];

// 明确不在本清单范围的故事。这些编号必须出现在"不在范围内的故事"表里并带有理由，
// 否则读者无法区分"漏了"和"故意不做"。
const EXCLUDED = [
  'US-107', 'US-108', 'US-208', 'US-504', 'US-505', 'US-506',
  'US-601', 'US-602', 'US-603', 'US-604', 'US-605',
  'US-701', 'US-702', 'US-703', 'US-704', 'US-801',
  'US-901', 'US-902', 'US-903',
];

const text = readFileSync(checklist, 'utf8');

// 每个模块的最少用例数。用户故事编号出现在标题和说明里，单看"US 编号在不在文中"
// 抓不到"把某个用例行删掉"——那正是规范禁止的规避失败的做法。这里对模块下界
// 逐个数，删一行就会掉到阈值以下。
const MIN_CASES_PER_MODULE = {
  ACC: 8, LED: 7, LST: 8, CAT: 4, BUD: 5, IMP: 9, CAL: 7, STA: 7, ERR: 9,
};

/** 取所有形如 `| ID | ... |` 的用例行，按 `|` 切分。 */
function tableRows(body) {
  return body
    .split(/\r?\n/)
    .filter((line) => line.startsWith('|'))
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()))
    .filter((cells) => cells.length > 0);
}

const rows = tableRows(text);

// 用例表只在 §6「分模块冒烟用例」内。其它章节（如 §7 偏差表）也会引用 STA-04
// 这类编号，若不限定章节范围，它们会被误当成用例行。
function sectionBody(body, heading) {
  const start = body.indexOf(heading);
  assert.notEqual(start, -1, `清单缺少章节「${heading}」`);
  const rest = body.slice(start + heading.length);
  const next = rest.search(/\n## /u);
  return next === -1 ? rest : rest.slice(0, next);
}
const casesSection = sectionBody(text, '## 6. 分模块冒烟用例');
const caseRows = tableRows(casesSection).filter((cells) => /^[A-Z]{3}-\d{2}$/u.test(cells[0]));

test('冒烟清单存在且用例表可解析', () => {
  assert.ok(existsSync(checklist), '冒烟清单文件缺失');
  assert.ok(caseRows.length >= 50, `用例过少（${caseRows.length}），疑似表格结构被破坏`);
});

test('每个用例 ID 唯一且格式统一', () => {
  const ids = caseRows.map((cells) => cells[0]);
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual(duplicates, [], `用例 ID 重复：${duplicates.join(', ')}`);
});

test('每个用例行具备 ID、步骤、期望、结果、证据五列', () => {
  for (const cells of caseRows) {
    assert.equal(cells.length, 5, `${cells[0]} 列数不是 5：${JSON.stringify(cells)}`);
    const [id, step, expected, result] = cells;
    assert.ok(step.length > 0, `${id} 缺少步骤`);
    assert.ok(expected.length > 0, `${id} 缺少期望`);
    // 结果列必须是四个合法取值之一；阻塞/失败/延期要求带括号说明原因或前置，
    // 单纯写"阻塞"三个字会让执行人无法判断卡在哪一步。
    const value = result.replace(/（.*$/u, '').trim();
    assert.ok(RESULT_VALUES.has(value), `${id} 的结果取值非法：${result}`);
    if (value !== '通过') {
      assert.ok(result.length > value.length, `${id} 标为「${value}」时必须用括号写明原因或前置`);
    }
  }
});

test('范围内的每个用户故事都在 §6 的用例章节中出现', () => {
  // 必须限定在 §6 内。§1.1 的范围表本来就列了全部 24 条故事，若在全文里找，
  // 这条断言永远为真——那是空跑断言，抓不到"用例章节漏了某个故事"。
  const missing = IN_SCOPE.filter((story) => !casesSection.includes(story));
  assert.deepEqual(missing, [], `§6 用例章节没有覆盖以下用户故事：${missing.join(', ')}`);
});

test('§6 的每个用例小节都标注了它覆盖的用户故事', () => {
  // 每个 ### 6.x 标题末尾必须标注 US 编号；跨模块小节可标注「跨模块」，
  // 否则无法判断该小节对应哪条验收要求。
  const headings = casesSection.split(/\r?\n/).filter((line) => line.startsWith('### '));
  assert.ok(headings.length >= 8, `§6 的小节过少（${headings.length}）`);
  for (const heading of headings) {
    assert.match(heading, /US-\d{3}|跨模块/u, `小节标题未标注用户故事或「跨模块」：${heading}`);
  }
});

test('每个模块的用例数量不低于约定下界', () => {
  // 防止"删掉一个用例"让检查变绿：编号连续性单独由下一条守。
  for (const [prefix, minimum] of Object.entries(MIN_CASES_PER_MODULE)) {
    const count = caseRows.filter((cells) => cells[0].startsWith(`${prefix}-`)).length;
    assert.ok(count >= minimum,
      `${prefix} 模块只有 ${count} 条用例，低于约定的 ${minimum} 条；删减用例必须同时修改本测试并说明理由`);
  }
});

test('每个模块的用例编号从 01 连续且无空洞', () => {
  for (const prefix of Object.keys(MIN_CASES_PER_MODULE)) {
    const numbers = caseRows
      .filter((cells) => cells[0].startsWith(`${prefix}-`))
      .map((cells) => Number(cells[0].slice(prefix.length + 1)))
      .sort((a, b) => a - b);
    assert.ok(numbers.length > 0, `${prefix} 模块没有用例`);
    assert.deepEqual(numbers, numbers.map((_, index) => index + 1),
      `${prefix} 的用例编号不连续：${numbers.join(', ')}`);
  }
});

test('排除的故事都出现在排除表并带有理由', () => {
  // 排除表：两列，第一列以用户故事编号开头（允许带简述、允许用「、」合并多个），
  // 第二列是非空理由。范围内的表第一列是模块名，因此不会被这条规则误收。
  const excludedRows = rows.filter((cells) => cells.length === 2 && /^US-\d{3}/u.test(cells[0]));
  const declared = new Map();
  for (const [storyCell, reason] of excludedRows) {
    for (const story of storyCell.match(/US-\d{3}/gu) ?? []) declared.set(story, reason);
  }
  assert.ok(declared.size >= 10, `排除表解析到的故事过少（${declared.size}），疑似表格结构被破坏`);
  for (const story of EXCLUDED) {
    if (IN_SCOPE.includes(story)) continue;
    assert.ok(declared.has(story), `排除项 ${story} 未列入"不在范围内的故事"表，读者无法区分遗漏与有意排除`);
    assert.ok(declared.get(story).length > 0, `排除项 ${story} 缺少理由`);
  }
  // 反向：排除表里不应出现范围内的故事，否则同一故事既在范围又被排除。
  for (const story of IN_SCOPE) {
    assert.ok(!declared.has(story), `范围内故事 ${story} 同时出现在排除表`);
  }
});

test('清单不声称任何用例已通过', () => {
  const passed = caseRows.filter((cells) => cells[3].startsWith('通过'));
  assert.deepEqual(passed.map((cells) => cells[0]), [],
    '编制阶段不得把用例预填为通过；结果必须由执行人实测后填写');
});

test('清单引用的仓库内文档路径都真实存在', () => {
  // 相对链接与同目录文件名都要能在仓库里找到；外链与锚点不参与校验。
  const links = [...text.matchAll(/\]\((\.{1,2}\/[^)#\s]+|[^)\s/][^)#\s]*\.md)\)/gu)]
    .map((match) => match[1]);
  assert.ok(links.length >= 15, `解析到的文档链接过少（${links.length}），疑似正则失效`);
  const missing = links.filter((link) => !existsSync(resolve(dirname(checklist), link)));
  assert.deepEqual(missing, [], `引用了不存在的文档：\n${missing.join('\n')}`);
});

test('清单不把 CI 通过当作带数据升级或兼容证据', () => {
  assert.ok(/CI 的基础迁移通过\*\*不能\*\*代替/u.test(text),
    '必须显式声明 CI 基础迁移不能代替带数据升级与故障恢复证据');
  assert.ok(/跳过不能记作通过|未设置对应变量或未传目录时，相关演练会跳过/u.test(text),
    '必须声明被跳过的兼容演练不得记作通过');
});

test('清单声明本批不执行真机冒烟及其解锁前置', () => {
  assert.ok(/#86/u.test(text) && /#88/u.test(text), '必须点名测试环境与签名 APK 的依赖 issue');
  assert.ok(/阻塞/.test(text), '必须区分阻塞与延期');
  assert.ok(/Closes #90/u.test(text), '必须写明最终交付 MR 的关闭语义');
});
