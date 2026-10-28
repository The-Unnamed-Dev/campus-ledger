const rnPreset = require('@react-native/jest-preset');

module.exports = {
  ...rnPreset,
  setupFiles: [...rnPreset.setupFiles, './jest.setup.js'],
  // @react-navigation 的 lib/module 为 ESM，需交由 babel 转换。
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?|@react-navigation)/)',
  ],
};
