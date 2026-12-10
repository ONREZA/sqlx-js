import { resolve } from "node:path";
import ts from "../typescript-api";
import { loadNativeTypeScript } from "../typescript-native";

type NativeTypeScript = NonNullable<Awaited<ReturnType<typeof loadNativeTypeScript>>>;

export async function visitTypeScriptConfigs(
  configPath: string,
  visitFiles: (files: readonly string[], configPath: string) => boolean,
): Promise<boolean> {
  const visited = new Set<string>();
  const nativeCompilers = new Map<NativeTypeScript, InstanceType<NativeTypeScript["API"]>>();

  async function visit(path: string): Promise<boolean> {
    if (visited.has(path)) return false;
    visited.add(path);
    const read = ts.readConfigFile(path, ts.sys.readFile);
    if (read.error) throw new Error(`${path}: ${ts.flattenDiagnosticMessageText(read.error.messageText, "\n")}`);
    const classic = ts.parseJsonConfigFileContent(read.config, ts.sys, resolve(path, ".."), undefined, path);
    let files: readonly string[] = classic.fileNames;
    let references: readonly { path: string }[] | undefined = classic.projectReferences;

    if (classic.errors.length > 0) {
      // The native API recognizes newer option names and values. Keep classic
      // JSONC and project discovery diagnostics outside these option errors.
      const optionErrors = classic.errors.every(({ code }) => code === 5023 || code === 6046);
      const native = optionErrors ? await loadNativeTypeScript(path) : undefined;
      if (!native) {
        throw new Error(`${path}: ${classic.errors.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, "\n")).join("; ")}`);
      }
      const { API, flattenDiagnosticMessage } = native;
      let api = nativeCompilers.get(native);
      if (!api) {
        api = new API();
        nativeCompilers.set(native, api);
      }
      const parsed = await api.parseConfigFile(path);
      if (parsed.errors.length > 0) {
        throw new Error(`${path}: ${parsed.errors.map((error) => flattenDiagnosticMessage(error, "\n")).join("; ")}`);
      }
      files = parsed.fileNames;
      references = parsed.projectReferences;
    }

    if (visitFiles(files, path)) return true;
    for (const reference of references ?? []) {
      if (await visit(ts.resolveProjectReferencePath(reference))) return true;
    }
    return false;
  }

  try {
    return await visit(resolve(configPath));
  } finally {
    await Promise.all([...nativeCompilers.values()].map((api) => api[Symbol.asyncDispose]()));
  }
}
