import { confirmAction, reviewProgress } from '../src/screens/imports/importProgress';

const counts = (over: Partial<Parameters<typeof reviewProgress>[0]> = {}) => ({
  include: 0,
  skip: 0,
  pendingInvalid: 0,
  pendingConfirmation: 0,
  pendingDuplicate: 0,
  ...over,
});

describe('导入确认还差多少行', () => {
  it('刚上传时把所有干净行算作可一次确认，重复行仍等用户', () => {
    const progress = reviewProgress(
      counts({ include: 48, pendingDuplicate: 2, pendingAuto: 48 }),
    );
    expect(progress).toMatchObject({
      auto: 0,
      manual: 0,
      pendingAuto: 48,
      pendingEdited: 0,
      pendingAnomaly: 2,
      expected: 48,
      remaining: 50,
    });
  });

  it('批量确认后只剩重复行挡着，按钮文案能报出准确数字', () => {
    const progress = reviewProgress(
      counts({ include: 48, pendingDuplicate: 2, autoInclude: 48 }),
    );
    expect(progress).toMatchObject({
      auto: 48,
      pendingAuto: 0,
      expected: 48,
      remaining: 2,
    });
  });

  it('全部决定后不再阻塞确认入账', () => {
    const progress = reviewProgress(
      counts({ include: 46, skip: 4, autoInclude: 44, userInclude: 2 }),
    );
    expect(progress).toMatchObject({
      expected: 46,
      skipped: 4,
      remaining: 0,
    });
  });

  it('用户改过但没选入账的行不会被自动确认，仍然挡住确认', () => {
    const progress = reviewProgress(
      counts({ include: 47, pendingEdited: 1, autoInclude: 47 }),
    );
    expect(progress).toMatchObject({
      pendingEdited: 1,
      pendingAuto: 0,
      expected: 48,
      remaining: 1,
    });
  });

  it('旧版预览没有新字段时，用 include 减去已决定的数退回未决定数', () => {
    const progress = reviewProgress(counts({ include: 48, userInclude: 10 }));
    expect(progress).toMatchObject({ manual: 10, pendingAuto: 38, remaining: 38 });
  });

  it('负数与缺失字段都按零处理，不会让按钮显示负数', () => {
    const progress = reviewProgress({
      include: 0,
      skip: -1,
      pendingInvalid: 0,
      pendingConfirmation: 0,
      pendingDuplicate: 0,
      autoInclude: -3,
      pendingAuto: -2,
    });
    expect(progress).toMatchObject({ auto: 0, pendingAuto: 0, skipped: 0, remaining: 0 });
  });

  it('整份都是重复时没有可入账的行，主按钮改为结束导入而不是确认', () => {
    const progress = reviewProgress(counts({ pendingDuplicate: 50 }));
    expect(confirmAction(progress)).toBe('end');
  });

  it('已经决定的行全部跳过时同样结束，不会提交空确认', () => {
    const progress = reviewProgress(counts({ skip: 50 }));
    expect(confirmAction(progress)).toBe('end');
  });

  it('有可入账的行但还有待处理的行时阻断确认', () => {
    const progress = reviewProgress(
      counts({ include: 48, autoInclude: 48, pendingDuplicate: 2 }),
    );
    expect(confirmAction(progress)).toBe('blocked');
  });

  it('全部决定且有人账行时允许确认', () => {
    const progress = reviewProgress(
      counts({ include: 47, skip: 3, autoInclude: 45, userInclude: 2 }),
    );
    expect(confirmAction(progress)).toBe('confirm');
  });
});
