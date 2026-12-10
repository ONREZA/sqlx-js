import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import {
  readNativeSource,
  type NativeDiagnostic,
  type NativeSourceApi,
  type NativeSourceReader,
} from "./scan/typescript-source";

type NativeConfig = {
  fileNames: readonly string[];
  projectReferences?: readonly { path: string }[];
  errors: readonly NativeDiagnostic[];
};

type NativeTypeScript = {
  DiagnosticCategory: { Error: number };
  API: new () => AsyncDisposable & NativeSourceApi & {
    parseConfigFile(path: string): Promise<NativeConfig>;
  };
  flattenDiagnosticMessage(diagnostic: NativeDiagnostic, newline: string): string;
};

export async function loadNativeTypeScript(fromFile: string): Promise<NativeTypeScript | undefined> {
  let path: string;
  try {
    path = createRequire(fromFile).resolve("typescript/async");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "MODULE_NOT_FOUND" || code === "ERR_PACKAGE_PATH_NOT_EXPORTED") return undefined;
    throw error;
  }
  return await import(pathToFileURL(path).href) as NativeTypeScript;
}

export async function normalizeNativeSource(
  file: string,
  text: string,
  configPaths: readonly string[] = [],
): Promise<{ text: string } | { message: string; line: number; column: number } | undefined> {
  for (const fromFile of [...configPaths, file]) {
    const compiler = await loadNativeTypeScript(fromFile);
    if (!compiler) continue;
    const require = createRequire(fromFile);
    const { SyntaxKind } = require("typescript/ast") as { SyntaxKind: NativeSourceReader["syntaxKind"] };
    const { createFileSystem } = require("typescript/fs") as Pick<NativeSourceReader, "createFileSystem">;
    await using api = new compiler.API();
    const result = await readNativeSource({
      api,
      errorCategory: compiler.DiagnosticCategory.Error,
      createFileSystem,
      syntaxKind: SyntaxKind,
    }, file, text);
    if (!result || "text" in result) return result;
    return {
      message: compiler.flattenDiagnosticMessage(result.diagnostic, "\n"),
      line: (result.diagnostic.startPosition?.line ?? 0) + 1,
      column: (result.diagnostic.startPosition?.character ?? 0) + 1,
    };
  }
  return undefined;
}
