import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';

const sharedUi = 'src/components/ui/**';
const useSharedUi = 'Import the shared control from @/components/ui/*.';
const slotImport = { name: '@radix-ui/react-slot', message: useSharedUi };
const compositionRules = [
  {
    selector: 'JSXAttribute[name.name=/^(asChild|nativeButton)$/]',
    message: 'Compose UI SDK parts with the render prop, such as render={<a href="…" />}.',
  },
  {
    selector: 'JSXOpeningElement[name.name=/^(TooltipProvider|DirectionProvider)$/], JSXOpeningElement[name.property.name=/^(TooltipProvider|DirectionProvider)$/], ImportSpecifier[imported.name=/^(TooltipProvider|DirectionProvider)$/]',
    message: 'Use the shared control directly without a provider. Use render for composition.',
  },
];
const noTransitionAll = {
  selector: 'Literal[value=/(^|[^a-zA-Z0-9_-])transition-all([^a-zA-Z0-9_-]|$)/], TemplateElement[value.raw=/(^|[^a-zA-Z0-9_-])transition-all([^a-zA-Z0-9_-]|$)/]',
  message: 'Name the properties that transition and add motion-reduce:transition-none.',
};

export default [
  {
    ignores: ['dist/**', 'dist-chat/**', 'dist-mcp-app/**', 'node_modules/**', 'public/**'],
  },
  {
    files: ['**/*.{js,jsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
      globals: {
        ...globals.browser,
        __APP_BUILD_ID__: 'readonly',
        ...globals.es2021,
        ...globals.node,
      },
    },
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      // Catches exactly the class of bug that crashed /stats: hooks called
      // conditionally, after an early return, or in a different order
      // between renders.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: ['src/**/*.{js,jsx,mjs,cjs}'],
    ignores: [sharedUi],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [slotImport, { name: '@ui-sdk/react', message: useSharedUi }],
        patterns: [{ group: ['@ui-sdk/react/**'], message: useSharedUi }],
      }],
      'no-restricted-syntax': ['error', ...compositionRules, {
        selector: 'ImportExpression[source.value=/^@ui-sdk\\/react(?:\\/|$)/]',
        message: useSharedUi,
      }, {
        selector: 'CallExpression[callee.name="require"][arguments.0.value=/^@ui-sdk\\/react(?:\\/|$)/]',
        message: useSharedUi,
      }, {
        selector: 'ImportExpression[source.value="@radix-ui/react-slot"]',
        message: useSharedUi,
      }, {
        selector: 'CallExpression[callee.name="require"][arguments.0.value="@radix-ui/react-slot"]',
        message: useSharedUi,
      }],
    },
  },
  {
    files: ['src/components/ui/**/*.{js,jsx,mjs,cjs}'],
    rules: {
      'no-restricted-imports': ['error', { paths: [slotImport] }],
      'no-restricted-syntax': ['error', ...compositionRules, {
        selector: 'ImportExpression[source.value="@radix-ui/react-slot"]',
        message: useSharedUi,
      }, {
        selector: 'CallExpression[callee.name="require"][arguments.0.value="@radix-ui/react-slot"]',
        message: useSharedUi,
      }, noTransitionAll],
    },
  },
  {
    files: ['**/*.test.{js,jsx}', '**/setupTests.js'],
    languageOptions: {
      globals: {
        ...globals.jest,
        ...globals.node,
      },
    },
  },
];
