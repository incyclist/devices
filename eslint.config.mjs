import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';

export default [
    { ignores: ['lib/**', 'coverage/**', 'samples/**', 'tools/**', 'protos/**', '**/*.js', '**/*.cjs', '**/*.mjs'] },

    // the disable comments that were needed with the former rule set are not reported
    { linterOptions: { reportUnusedDisableDirectives: 'off' } },

    js.configs.recommended,
    ...tsPlugin.configs['flat/recommended'],

    {
        files: ['**/*.ts'],
        languageOptions: {
            parser: tsParser,
            ecmaVersion: 'latest',
            sourceType: 'module',
        },
        rules: {
            '@typescript-eslint/no-explicit-any': 'off',
            '@typescript-eslint/no-unused-vars': 'warn',
            '@typescript-eslint/no-require-imports': 'warn',
            '@typescript-eslint/no-unused-expressions': 'off',

            // Findings that existed when the linter was set up again: reported as warnings, until they are cleaned up
            'prefer-const': 'warn',
            'no-var': 'warn',
            'no-case-declarations': 'warn',
            'no-empty': 'warn',
            'no-async-promise-executor': 'warn',
            'no-fallthrough': 'warn',
            'no-constant-binary-expression': 'warn',
            '@typescript-eslint/no-empty-object-type': 'warn',
            '@typescript-eslint/no-non-null-asserted-optional-chain': 'warn',
            '@typescript-eslint/no-duplicate-enum-values': 'warn',
            '@typescript-eslint/ban-ts-comment': 'warn',
        },
    },
];
