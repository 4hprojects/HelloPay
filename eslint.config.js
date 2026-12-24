import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', 'var/', 'backups/', 'test-results/', 'playwright-report/'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2025, sourceType: 'module', globals: globals.node },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-console': 'error',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'prefer-const': 'error',
      eqeqeq: ['error', 'always'],
      curly: ['error', 'all'],
    },
  },
  { files: ['scripts/**'], rules: { 'no-console': 'off' } },
  { files: ['src/public/**/*.js', 'tests/e2e/**/*.js'], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
];
