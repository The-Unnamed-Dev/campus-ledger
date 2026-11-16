/**
 * NestJS 12 与 Prisma 7 都是 ESM-only，因此 server 走 ESM：
 * jest 必须以 `node --experimental-vm-modules` 启动（见 package.json 的 test 脚本），
 * 且 ts-jest 需要 useESM + 把 TS 源码里的 `./x.js` 映射回 `./x`。
 *
 * 文件后缀用 .cjs：package.json 是 `"type": "module"`，.js 会被当成 ESM 解析。
 *
 * @type {import('jest').Config}
 */
module.exports = {
  rootDir: '.',
  testEnvironment: 'node',
  // scrypt、真实解码子进程和文件 ACL 检查均占原生资源，避免按宿主机核心数无界放大测试进程。
  maxWorkers: 2,
  roots: ['<rootDir>/src', '<rootDir>/test'],
  setupFiles: ['<rootDir>/test/setup-env.ts'],
  testTimeout: 15000,
  testRegex: '.*\\.spec\\.ts$',
  moduleFileExtensions: ['js', 'json', 'ts'],
  extensionsToTreatAsEsm: ['.ts'],
  transform: {
    '^.+\\.ts$': [
      'ts-jest',
      {
        tsconfig: '<rootDir>/tsconfig.json',
        useESM: true,
        // TS151002：nodenext 下的 hybrid module 提示。这里不开 isolatedModules，
        // 因为 Nest 的 DI 依赖 emitDecoratorMetadata，isolatedModules 会削弱它。
        diagnostics: { ignoreCodes: [151002] },
      },
    ],
  },
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    'src/users/avatar-volume.mjs',
    'src/imports/*.mjs',
    'src/reports/*.mjs',
    // Prisma 生成物与进程入口不计入：前者不是我们的代码，后者只能在真实启动路径覆盖
    '!src/generated/**',
    '!src/main.ts',
  ],
  // 覆盖率基线：docs/代码评审与测试.md 第 2.2.5 条要求随骨架落位。
  // 取 80% 作为下限，低于此值说明新增代码基本没测。
  coverageThreshold: {
    global: {
      statements: 80,
      branches: 80,
      functions: 80,
      lines: 80,
    },
  },
};
