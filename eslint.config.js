import firebaseRulesPlugin from "@firebase/eslint-plugin-security-rules";

export default [
  {
    ignores: ["dist/**/*", "node_modules/**/*", "vendor/**/*", "data/**/*"],
  },
  firebaseRulesPlugin.configs["flat/recommended"],
];
