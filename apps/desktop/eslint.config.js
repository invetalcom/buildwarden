import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: ["dist", "dist-release", "node_modules", "out"],
  },
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      // Preserve the existing Hooks checks; React Compiler adoption is separate.
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      // ESLint 10 added these to recommended; retain the previous lint policy.
      "no-useless-assignment": "off",
      "preserve-caught-error": "off",
      // `using` bindings exist to run their dispose step, not to be read.
      "@typescript-eslint/no-unused-vars": ["error", { ignoreUsingDeclarations: true }],
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],
    },
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["**/*.test.{ts,tsx}"],
    rules: {
      // The app speaks English; a bare call would format dates and numbers in the system's language.
      "no-restricted-syntax": ["error",
        { selector: "CallExpression[callee.property.name=/^toLocale(Date|Time)?String$/][arguments.length=0]", message: "Pass APP_LOCALE from @buildwarden/shared, or use lib/locale-format." },
        { selector: "CallExpression[callee.property.name=/^toLocale(Date|Time)?String$/] > Identifier[name='undefined']:first-child", message: "Pass APP_LOCALE from @buildwarden/shared." },
        { selector: "CallExpression[callee.property.name=/^toLocale(Date|Time)?String$/] > ArrayExpression[elements.length=0]", message: "Pass APP_LOCALE from @buildwarden/shared." },
        { selector: "NewExpression[callee.object.name='Intl'][arguments.length=0]", message: "Pass APP_LOCALE from @buildwarden/shared." },
        { selector: "NewExpression[callee.object.name='Intl'] > Identifier[name='undefined']", message: "Pass APP_LOCALE from @buildwarden/shared." },
      ],
    },
  },
);
