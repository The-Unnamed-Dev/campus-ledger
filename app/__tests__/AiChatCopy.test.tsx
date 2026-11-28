import { fireEvent, render, screen } from '@testing-library/react-native';
import { NativeModules } from 'react-native';
import { Answer } from '../src/ai/ChatParts';
import type { AiOperation } from '../src/ai/aiApi';

const answer: AiOperation = {
  operationId: 'b'.repeat(32),
  question: '11 月支出多少？',
  status: 'succeeded',
  reason: null,
  answer: { text: '11 月支出 **3607.92 元**。', basis: { month: '2026-11', years: [2026], dateRange: null } },
  points: { charged: '2' },
};
const originalClipboard = NativeModules.ChatClipboard;

afterEach(() => {
  NativeModules.ChatClipboard = originalClipboard;
});

test('copies only the selected question or rendered reply', async () => {
  const copyText = jest.fn().mockResolvedValue(undefined);
  NativeModules.ChatClipboard = { copyText };
  await render(<Answer operation={answer} showQuestion onBasis={jest.fn()} />);
  await fireEvent.press(screen.getByRole('button', { name: '复制提问' }));
  await fireEvent.press(screen.getByRole('button', { name: '复制回答' }));
  expect(copyText.mock.calls).toEqual([['11 月支出多少？'], ['11 月支出 3607.92 元。']]);
  expect(screen.getAllByText('已复制')).toHaveLength(2);
});

test('offers question copy on a failed operation and reports a clipboard failure', async () => {
  NativeModules.ChatClipboard = { copyText: jest.fn().mockRejectedValue(new Error()) };
  await render(<Answer operation={{ ...answer, status: 'unknown', reason: 'outcome_unknown', answer: null, points: undefined }}
    showQuestion onBasis={jest.fn()} />);

  expect(screen.queryByRole('button', { name: '复制回答' })).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: '复制提问' }));
  expect(screen.getByText('复制失败，请重试')).toBeDefined();
});
