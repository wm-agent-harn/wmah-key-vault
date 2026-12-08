import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
    },
    rules: {
      'react-refresh/only-export-components': 'off',
    },
  },
  {
    // Playwright, not React: fixtures are `async ({}, use) => …`, and `use` is not a hook.
    files: ['e2e/**/*.ts', 'playwright.config.ts'],
    languageOptions: {
      globals: globals.node,
    },
    rules: {
      'react-hooks/rules-of-hooks': 'off',
      'no-empty-pattern': 'off',
      // The specs check src/lib/format.ts's output; their oracle (e2e/kst.ts) is not it.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/src/lib/format', '**/src/lib/format.ts'],
              message: 'Format times with e2e/kst.ts, not the code under test.',
            },
          ],
        },
      ],
    },
  },
  {
    // The specs' KST oracle is e2e/kst.ts, built from Intl and not from src/lib/format.ts
    // (the code under test). A spec that formats a time itself grows a second copy of it.
    files: ['e2e/**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[object.name='Intl']",
          message: 'Format times with e2e/kst.ts, the specs\' one Intl helper.',
        },
        {
          selector:
            'CallExpression[callee.property.name=/^toLocale(Date|Time)?String$/]',
          message: 'Format times with e2e/kst.ts, the specs\' one Intl helper.',
        },
      ],
    },
  },
])
