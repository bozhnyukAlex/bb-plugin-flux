import a11y from "eslint-plugin-jsx-a11y";
import hooks from "eslint-plugin-react-hooks";
import simpleImportSort from "eslint-plugin-simple-import-sort";
import ts from "typescript-eslint";

export default [
  { ignores: ["dist/**", ".check/**", "node_modules/**", "test-results/**"] },
  ...ts.configs.recommended,
  {
    files: ["**/*.{ts,tsx,mjs}"],
    plugins: { "simple-import-sort": simpleImportSort },
    rules: { "simple-import-sort/imports": "error" },
  },
  {
    files: ["src/{app,shared}/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?:\\.{1,2}/|@/)(?:.*/)?server(?:/|$)",
              allowTypeImports: true,
              message:
                "Use import type for server contracts. Keep shared runtime code in src/shared.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["**/*.{ts,tsx}"],
    plugins: { "react-hooks": hooks, "jsx-a11y": a11y },
    rules: {
      ...a11y.flatConfigs.recommended.rules,
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
    },
  },
];
