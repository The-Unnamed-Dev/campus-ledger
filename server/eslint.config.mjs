import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'src/generated/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['scripts/db/**/*.mjs', 'test/migration/**/*.mjs', 'src/users/*.mjs', 'src/imports/*.mjs', 'src/reports/*.mjs', 'test/imports/*.mjs', 'test/reports/*.mjs', 'scripts/avatar-storage.mjs', 'scripts/dev-account.mjs', 'scripts/admin-account.mjs', 'scripts/backup-permission.mjs', 'test/backup-permission.test.mjs', 'test/*.mjs', 'test/users/*.mjs'],
    languageOptions: { globals: {
      process: 'readonly', console: 'readonly', URL: 'readonly',
      setTimeout: 'readonly', clearTimeout: 'readonly', Buffer: 'readonly',
      AbortController: 'readonly',
      setInterval: 'readonly',
      TextDecoder: 'readonly',
      structuredClone: 'readonly',
    } },
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      parserOptions: {
        ecmaVersion: 2023,
        sourceType: 'module',
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          // 允许「解构以剔除某个字段」的写法：const { password: _pw, ...rest } = obj
          ignoreRestSiblings: true,
        },
      ],
    },
  },
);
