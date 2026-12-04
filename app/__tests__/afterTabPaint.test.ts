import { afterTabPaint } from '../src/navigation/afterTabPaint';

function frames() {
  const pending = new Map<number, (time: number) => void>();
  let next = 0;
  jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(run => {
    const id = ++next;
    pending.set(id, run);
    return id;
  });
  jest.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(id => {
    if (id != null) pending.delete(id);
  });
  return () => {
    for (const [id, run] of [...pending]) {
      if (pending.delete(id)) run(0);
    }
  };
}

afterEach(() => {
  jest.restoreAllMocks();
});

it('先给切页留出一帧，再执行刷新', () => {
  const advanceFrame = frames();
  const refresh = jest.fn();
  afterTabPaint(refresh);
  advanceFrame();
  expect(refresh).not.toHaveBeenCalled();
  advanceFrame();
  expect(refresh).toHaveBeenCalledTimes(1);
});

it.each([0, 1])('第 %i 帧后再次切页，可以取消未执行的工作', elapsed => {
  const advanceFrame = frames();
  const refresh = jest.fn();
  const cancel = afterTabPaint(refresh);
  if (elapsed) advanceFrame();
  cancel();
  advanceFrame();
  advanceFrame();
  expect(refresh).not.toHaveBeenCalled();
});
