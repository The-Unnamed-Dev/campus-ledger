import { readGameCapability } from '../../src/game/game-runtime.js';

describe('青禾校园开关（Spec 10 §13.2）', () => {
  it('默认开放：未设置或为空时校园就是主界面', () => {
    expect(readGameCapability({})).toEqual({ enabled: true });
    expect(readGameCapability({ GAME_ENABLED: '' })).toEqual({ enabled: true });
    expect(readGameCapability({ GAME_ENABLED: 'true' })).toEqual({ enabled: true });
  });

  it('应急关闭：false、0、off（不分大小写、可带空白）', () => {
    for (const value of ['false', 'FALSE', ' False ', '0', 'off', 'OFF']) {
      expect(readGameCapability({ GAME_ENABLED: value })).toEqual({ enabled: false });
    }
  });
});
