import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AddEntrySheet, DeleteConfirmSheet } from '../src/screens/ledger/LedgerSheets';
import type { Category } from '../src/screens/ledger/ledgerApi';

const categories: Category[] = [
  {
    id: 'c'.repeat(32), name: '餐饮', icon: 'food', direction: 'expense', isPreset: true,
    createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
  },
  {
    id: 'd'.repeat(32), name: '生活费', icon: 'salary', direction: 'income', isPreset: true,
    createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
  },
];

function wrap(ui: React.ReactElement) {
  return render(<SafeAreaProvider>{ui}</SafeAreaProvider>);
}

describe('记一笔面板', () => {
  it('数字键盘输入金额，完成时提交规范两位小数且不传来源', async () => {
    const onSave = jest.fn();
    const screen = await wrap(
      <AddEntrySheet
        visible
        categories={categories}
        onClose={jest.fn()}
        onSave={onSave}
      />,
    );
    await screen.findByLabelText('金额 ¥0.00');
    await screen.findByText('¥0.00');
    for (const key of ['1', '8', '.', '0', '0']) {
      await fireEvent.press(await screen.findByLabelText(key));
    }
    await fireEvent.press(await screen.findByLabelText('餐饮'));
    await fireEvent.press(await screen.findByLabelText('保存'));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      amount: '18.00',
      direction: 'expense',
      categoryId: categories[0].id,
    }));
    expect(onSave.mock.calls[0][0]).not.toHaveProperty('source');
  });

  it('金额为空时弹窗提示，关闭后可以继续输入和保存', async () => {
    const onSave = jest.fn();
    const screen = await wrap(
      <AddEntrySheet visible categories={categories} onClose={jest.fn()} onSave={onSave} />,
    );
    await fireEvent.press(await screen.findByLabelText('保存'));
    expect(onSave).not.toHaveBeenCalled();
    await screen.findByRole('header', { name: '检查金额' });
    await screen.findByText('请输入金额');
    await fireEvent.press(screen.getByRole('button', { name: '知道了' }));
    expect(screen.queryByRole('header', { name: '检查金额' })).toBeNull();
    await fireEvent.press(screen.getByLabelText('1'));
    await fireEvent.press(screen.getByLabelText('保存'));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ amount: '1.00' }));
  });

  it('切换收支时更新分类并保留已填写的金额、商户和备注', async () => {
    const screen = await wrap(
      <AddEntrySheet visible categories={categories} onClose={jest.fn()} onSave={jest.fn()} />,
    );
    await fireEvent.press(await screen.findByLabelText('餐饮'));
    await fireEvent.press(screen.getByLabelText('1'));
    await fireEvent.changeText(screen.getByLabelText('商户'), '校园书店');
    await fireEvent.changeText(screen.getByLabelText('备注'), '样例');
    await fireEvent.press(await screen.findByLabelText('收入'));
    await screen.findByLabelText('生活费');
    expect(screen.queryByLabelText('餐饮')).toBeNull();
    expect(screen.getByLabelText('金额 ¥1.00')).toBeTruthy();
    expect(screen.getByLabelText('商户').props.value).toBe('校园书店');
    expect(screen.getByLabelText('备注').props.value).toBe('样例');
    expect(screen.getByLabelText('保存')).toBeTruthy();
  });

  it('第二行的自定义分类可以选择并保存', async () => {
    const secondRowCategories: Category[] = ['生活', '出行', '学习', '娱乐', '其他', '奶茶']
      .map((name, index) => ({
        ...categories[0], id: String(index + 1).repeat(32), name,
        isPreset: name !== '奶茶',
      }));
    const onSave = jest.fn();
    const screen = await wrap(
      <AddEntrySheet visible categories={[categories[0], ...secondRowCategories]}
        onClose={jest.fn()} onSave={onSave} />,
    );
    await fireEvent.press(await screen.findByLabelText('奶茶'));
    await fireEvent.press(screen.getByLabelText('1'));
    await fireEvent.press(screen.getByLabelText('保存'));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      categoryId: secondRowCategories[5].id,
    }));
  });
});

describe('删除确认', () => {
  const entry = {
    amount: '18.00', merchant: '三食堂', note: null,
    occurredOn: '2026-11-13', direction: 'expense' as const,
  };

  it('显示金额、分类与日期，只有确认删除才回调', async () => {
    const onCancel = jest.fn();
    const onConfirm = jest.fn();
    const screen = await wrap(
      <DeleteConfirmSheet visible entry={entry} categoryLabel="餐饮" onCancel={onCancel} onConfirm={onConfirm} />,
    );
    await screen.findByText('删除这笔账目？');
    expect(screen.getByText('−¥18.00')).toBeTruthy();
    expect(screen.getByText(/餐饮 · 2026年11月13日 周五/)).toBeTruthy();
    expect(screen.queryByText(/三食堂/)).toBeNull();
    await fireEvent.press(await screen.findByLabelText('保留账目'));
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    await fireEvent.press(await screen.findByLabelText('确认删除'));
    expect(onConfirm).toHaveBeenCalled();
  });

  it('无商户、备注和分类时显示未分类，不显示未填写对象', async () => {
    const withoutObject = { ...entry, merchant: null, note: null };
    const screen = await wrap(
      <DeleteConfirmSheet visible entry={withoutObject}
        onCancel={jest.fn()} onConfirm={jest.fn()} />,
    );
    await screen.findByText('删除这笔账目？');
    expect(screen.getByText(/未分类 · 2026年11月13日 周五/)).toBeTruthy();
    expect(screen.queryByText(/未填写对象/)).toBeNull();
  });
});
