// Injected at build time by babel-plugin-transform-define.
// RN 运行时由 metro 提供 process，类型在此声明（不引入 node types）。
declare global {
  var process: {
    env: ProcessEnv;
  };

  interface ProcessEnv {
    API_BASE_URL?: string;
    NODE_ENV?: 'development' | 'production' | 'test';
  }
}

export {};
