import { jest } from '@jest/globals';
import { createContext, runInContext } from 'node:vm';
import { userManagementScript } from '../src/announcements/admin-users-page.js';

class ElementStub {
  textContent = '';
  hidden = false;
  open = false;
  disabled = false;
  value = '';
  name = '';
  children: ElementStub[] = [];
  private readonly events = new Map<string, (event?: unknown) => void>();

  constructor(readonly tag: string) {}
  append(...children: ElementStub[]) { this.children.push(...children); }
  replaceChildren(...children: ElementStub[]) { this.children = children; }
  querySelector(tag: string) { return this.children.find(child => child.tag === tag); }
  addEventListener(name: string, fn: (event?: unknown) => void) { this.events.set(name, fn); }
  setAttribute() {}
  focus() {}
  click() { this.events.get('click')?.(); }
  fire(event: string) { this.events.get(event)?.({ preventDefault: () => undefined }); }
  showModal() { this.open = true; this.hidden = false; }
  close() { this.open = false; this.events.get('close')?.(); }
}

/** 每次 showUser 都从零构建弹窗，按标签定位比按下标更稳。 */
const byTag = (parent: ElementStub, tag: string, index = 0) =>
  parent.children.filter(child => child.tag === tag)[index];

function setup(api: jest.Mock) {
  const detail = new ElementStub('dialog');
  const retry = new ElementStub('button');
  const status = new ElementStub('p');
  const rows = new ElementStub('ul');
  const more = new ElementStub('button');
  const elements = new Map([
    ['#user-detail', detail], ['#user-retry', retry], ['#user-status', status],
    ['#user-rows', rows], ['#user-more', more],
  ]);
  const context = createContext({
    document: {
      querySelector: (selector: string) => elements.get(selector),
      createElement: (tag: string) => new ElementStub(tag),
    },
    // 表单脚本用 new FormData(form) 读取字段，替身按 label>input 的顺序展开。
    FormData: class {
      constructor(form: ElementStub) {
        return form.children.filter(child => child.tag === 'label')
          .map(label => [label.children[0]!.name, label.children[0]!.value]);
      }
    },
    session: { userId: 'actor' },
    crypto: { randomUUID: () => 'fixed-key' },
    api,
    testUser: { id: 'target', account: 'student', enabled: true, securityVersion: 12, role: 'user', online: true,
      createdAt: '2026-11-01T00:00:00Z', profile: { nickname: '小明', school: '同济', grade: '大三', version: 3 } },
  });
  runInContext(userManagementScript, context);
  return { context, detail, retry, status, rows };
}

test('停用账号需要弹窗内的显式二次确认', async () => {
  const api = jest.fn(async () => { throw new Error('simulated connection loss'); });
  const { context, detail, retry } = setup(api);
  runInContext('showUser(testUser)', context);

  expect(detail.open).toBe(true);
  const statusButton = byTag(detail, 'button', 1)!;
  const confirmation = byTag(detail, 'div')!;
  expect(confirmation.hidden).toBe(true);
  statusButton.click();
  expect(confirmation.hidden).toBe(false);
  byTag(confirmation, 'button', 1)!.click();
  expect(confirmation.hidden).toBe(true);
  expect(api).not.toHaveBeenCalled();

  statusButton.click();
  byTag(confirmation, 'button', 0)!.click();
  expect(api).toHaveBeenCalledWith('/admin/users/target/status', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'fixed-key' },
    body: JSON.stringify({ enabled: false, version: 12 }),
  }, { userId: 'actor' });
  await Promise.resolve();
  expect(retry.hidden).toBe(false);
});

test('关闭按钮收起弹窗并清空内容，结果未确认的请求仍可重试', async () => {
  const api = jest.fn(async () => { throw new Error('offline'); });
  const { context, detail, retry } = setup(api);
  runInContext('showUser(testUser)', context);
  byTag(detail, 'button', 1)!.click();
  byTag(byTag(detail, 'div')!, 'button', 0)!.click();
  await Promise.resolve();
  expect(retry.hidden).toBe(false);

  byTag(detail, 'button', 0)!.click();
  expect(detail.open).toBe(false);
  expect(detail.children).toHaveLength(0);
});

test('保存资料时只提交变化的字段，并带上当前资料版本', async () => {
  const api = jest.fn(async () => ({ id: 'receipt' }));
  const { context, detail } = setup(api);
  runInContext('showUser(testUser)', context);
  const form = byTag(detail, 'form')!;
  const inputs = form.children.filter(child => child.tag === 'label').map(label => label.children[0]!);
  expect(inputs.map(input => input.value)).toEqual(['小明', '同济', '大三']);
  inputs[1]!.value = '复旦';
  form.fire('submit');

  const call = api.mock.calls[0] as unknown as [string, { body: string }];
  expect(JSON.parse(call[1].body)).toEqual({ version: 3, school: '复旦' });
});

test('没有变更时不发请求，只提示', async () => {
  const api = jest.fn(async () => ({ id: 'receipt' }));
  const { context, detail, status } = setup(api);
  runInContext('showUser(testUser)', context);
  byTag(detail, 'form')!.fire('submit');
  expect(api).not.toHaveBeenCalled();
  expect(status.textContent).toBe('资料没有变更。');
});
