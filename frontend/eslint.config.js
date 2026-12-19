// ESLint flat config (ESLint 10). Migrated from .eslintrc.json as part of the
// eslint 8 -> 10 major upgrade. Semantics are unchanged, with one exception:
// `eslint-plugin-filenames` is unmaintained and its rules declare no schema,
// which ESLint 10 rejects, so `filenames/match-regex` is reimplemented inline
// below (same regex, same basename-without-extension behavior) and the
// plugin dependency is dropped.
import path from 'node:path'
import js from '@eslint/js'
import tsParser from '@typescript-eslint/parser'
import tsPlugin from '@typescript-eslint/eslint-plugin'
import reactHooks from 'eslint-plugin-react-hooks'

const filenamesPlugin = {
  rules: {
    'match-regex': {
      meta: {
        type: 'suggestion',
        schema: [{ type: 'string' }, { type: 'boolean' }],
        messages: {
          noMatch: "Filename '{{name}}' does not match the naming convention.",
        },
      },
      create(context) {
        const [regexString] = context.options
        const conventionRegexp = regexString
          ? new RegExp(regexString)
          : /^([a-z0-9]+)([A-Z][a-z0-9]+)*$/
        return {
          Program(node) {
            const filename = context.filename
            if (filename === '<text>' || filename === '<input>') return
            const ext = path.extname(filename)
            const name = path.basename(filename, ext)
            if (!conventionRegexp.test(name)) {
              context.report({
                node,
                messageId: 'noMatch',
                data: { name: path.basename(filename) },
              })
            }
          },
        }
      },
    },
  },
}

export default [
  {
    ignores: ['dist', 'node_modules', 'coverage', 'wailsjs', 'bindings'],
  },
  js.configs.recommended,
  // @typescript-eslint recommended (includes the eslint-recommended overrides)
  ...tsPlugin.configs['flat/recommended'],
  reactHooks.configs.flat.recommended,
  {
    files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2020,
      sourceType: 'module',
    },
    plugins: {
      filenames: filenamesPlugin,
    },
    rules: {
      'max-lines': ['error', { max: 200, skipBlankLines: true, skipComments: true }],
      complexity: ['error', 10],
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      'filenames/match-regex': ['error', '^([a-z0-9]+(-[a-z0-9]+)*)(\\.test)?$', false],
    },
  },
  {
    files: ['**/*.test.ts', '**/*.test.tsx'],
    rules: {
      'max-lines': 'off',
    },
  },
  {
    files: ['src/protocol.ts'],
    rules: {
      'max-lines': ['error', { max: 400, skipBlankLines: true, skipComments: true }],
    },
  },
]
