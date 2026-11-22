// Injected at build time by babel-plugin-transform-define.
// RN 运行时由 metro 提供 process，类型在此声明（不引入 node types）。
declare global {
  var process: {
    env: ProcessEnv;
  };

  interface ProcessEnv {
    AUTH_RESET_LINK_URL?: string;
    API_BASE_URL?: string;
    AUTH_DIRECT_REGISTRATION?: string;
    AUTH_PHONE_SMS?: string;
    LEDGER_INSTALLMENTS?: string;
    NODE_ENV?: 'development' | 'production' | 'test';
  }
  var crypto: { getRandomValues<T extends ArrayBufferView>(value: T): T };
}

export {};
