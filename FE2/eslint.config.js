// ESLint flat config: JS 기본 권장 + typescript-eslint 권장 + react-hooks 권장 규칙.
// 사용자·관리자·개발 서버 빌드 산출물은 검사하지 않는다.
import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';
import { defineConfig, globalIgnores } from 'eslint/config';

export default defineConfig(
  globalIgnores(['dist', 'dist-admin', 'dist-dev', 'dist-zt']),
  {
    files: ['**/*.{ts,tsx,js}'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended, reactHooks.configs.flat.recommended],
    languageOptions: { ecmaVersion: 2022, globals: globals.browser },
  },
);
