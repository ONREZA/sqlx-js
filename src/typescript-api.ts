import { createRequire } from "node:module";

export type { default as Ts } from "@typescript/typescript6";

type Compiler = typeof import("@typescript/typescript6");
const require = createRequire(import.meta.url);

function loadClassicCompiler(): Compiler {
  for (const packageName of ["typescript", "@typescript/typescript6"]) {
    let path: string;
    try {
      path = require.resolve(packageName);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error;
      continue;
    }

    const compiler = require(path) as Partial<Compiler>;
    if (compiler.version?.startsWith("6.") && typeof compiler.createSourceFile === "function") {
      return compiler as Compiler;
    }
  }

  throw new Error(
    "sqlx-js: The TypeScript 6 compiler API is required for source scanning. "
    + 'Install TypeScript 6 with `npm install --save-dev "typescript@>=6 <7"`, '
    + "or add `@typescript/typescript6` alongside TypeScript 7.",
  );
}

export default loadClassicCompiler();
