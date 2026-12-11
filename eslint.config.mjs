import js from '@eslint/js';
import simpleImportSort from 'eslint-plugin-simple-import-sort';
import tseslint from 'typescript-eslint';

export default tseslint.config(
    {ignores: ['dist', 'node_modules']},
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
        files: ['**/*.{ts,mjs}'],
        plugins: {'simple-import-sort': simpleImportSort},
        rules: {
            indent: ['error', 4, {SwitchCase: 1}],
            quotes: ['error', 'single', {avoidEscape: true}],
            semi: ['error', 'always'],
            'object-curly-spacing': ['error', 'never'],
            // 未定義的識別字交給 TypeScript 檢查
            'no-undef': 'off',
            'simple-import-sort/imports': 'error',
            'simple-import-sort/exports': 'error',
            '@typescript-eslint/no-unused-vars': ['error', {argsIgnorePattern: '^_', varsIgnorePattern: '^_'}],
        },
    },
    {
        // 套件的程式不得引入 rxjs：與框架、函式庫無關是這個套件的前提
        files: ['src/**/*.ts'],
        rules: {
            '@typescript-eslint/no-restricted-imports': ['error', {patterns: [{group: ['rxjs', 'rxjs/*', 'react', 'react/*', '@angular/*', 'vue'], message: 'This package must stay framework-agnostic.'}]}],
        },
    },
);
