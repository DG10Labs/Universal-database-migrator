import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      // The landing and guide pages are long-form prose; escaping every apostrophe/quote as an
      // HTML entity hurts readability without changing behaviour. Keep the rest of the ruleset.
      'react/no-unescaped-entities': 'off',
    },
  },
  // Override default ignores of eslint-config-next:
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
