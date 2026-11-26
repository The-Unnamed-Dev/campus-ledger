import js from '@eslint/js';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * 管理端 lint 配置。
 *
 * 与 app/ 的差异：管理端是 Web 前端，可访问性用 jsx-a11y（app 用的是 RN 专用规则），
 * 其余口径一致——类型检查严格、禁止 any、禁止未使用变量。
 *
 * jsx-a11y 是「机械检查层」，它的通过不构成 WCAG 合规声明（admin/AGENTS.md §2）。
 */
export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.browser },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: {
      'jsx-a11y': jsxA11y,
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...jsxA11y.flatConfigs.recommended.rules,
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      'react-refresh/only-export-components': ['error', { allowConstantExport: true }],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
      // 断言属性而非文本（admin/AGENTS.md §2）：测试里禁止用 text 查询替掉语义查询，
      // 但这条无法由 lint 可靠判断，这里只禁止最容易退化的实现——直接读 textContent。
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.property.name='textContent']",
          message: '断言语义角色而非 textContent；确需检查文案请用 toHaveTextContent。',
        },
      ],
    },
  },
  {
    files: ['test/**/*.{ts,tsx}', 'vitest.setup.ts'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      // 测试需要断言「不存在范围选择控件」，允许读取容器结构。
      'no-restricted-syntax': 'off',
    },
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: { ...globals.node } },
  },
);
