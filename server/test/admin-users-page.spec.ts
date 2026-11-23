import { jest } from '@jest/globals';
import { createContext, runInContext } from 'node:vm';
import { userManagementScript } from '../src/announcements/admin-users-page.js';

class ElementStub {
  textContent = '';
  hidden = false;
  children: ElementStub[] = [];
  private readonly events = new Map<string, () => void>();

  constructor(readonly tag: string) {}
  append(...children: ElementStub[]) { this.children.push(...children); }
  replaceChildren(...children: ElementStub[]) { this.children = children; }
  querySelector(tag: string) { return this.children.find(child => child.tag === tag); }
  addEventListener(name: string, fn: () => void) { this.events.set(name, fn); }
  focus() {}
  click() { this.events.get('click')?.(); }
}

test('disabling an account requires explicit inline confirmation', async () => {
  const detail = new ElementStub('div');
  const retry = new ElementStub('button');
  const status = new ElementStub('p');
  const api = jest.fn(async () => { throw new Error('simulated connection loss'); });
  const elements = new Map([['#user-detail', detail], ['#user-retry', retry], ['#user-status', status]]);
  const context = createContext({
    document: {
      querySelector: (selector: string) => elements.get(selector),
      createElement: (tag: string) => new ElementStub(tag),
    },
    session: { userId: 'actor' },
    crypto: { randomUUID: () => 'fixed-confirmation-key' },
    api,
    testUser: { id: 'target', account: 'student', enabled: true, securityVersion: 12 },
  });
  runInContext(userManagementScript, context);
  runInContext('showUser(testUser)', context);

  const statusButton = detail.children[1]!;
  const confirmation = detail.children[2]!;
  expect(confirmation.hidden).toBe(true);
  statusButton.click();
  expect(confirmation.hidden).toBe(false);
  confirmation.children[2]!.click();
  expect(confirmation.hidden).toBe(true);
  expect(api).not.toHaveBeenCalled();

  statusButton.click();
  confirmation.children[1]!.click();
  expect(api).toHaveBeenCalledWith('/admin/users/target/status', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'fixed-confirmation-key' },
    body: JSON.stringify({ enabled: false, version: 12 }),
  }, { userId: 'actor' });
  await Promise.resolve();
  expect(retry.hidden).toBe(false);
});
