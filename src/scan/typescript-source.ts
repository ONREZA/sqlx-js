type NativeNode = {
  readonly kind: number;
  readonly end: number;
  readonly importClause?: NativeNode & { readonly phaseModifier?: number; readonly namedBindings?: NativeNode };
  readonly name?: NativeNode;
  readonly attributes?: NativeNode;
  getStart(): number;
  getChildren(): readonly NativeNode[];
  forEachChild(visit: (child: NativeNode) => void): void;
};

export type NativeDiagnostic = {
  readonly category: number;
  readonly startPosition?: { readonly line: number; readonly character: number };
};

type NativeProgram = AsyncDisposable & {
  getSyntacticDiagnostics(): Promise<readonly NativeDiagnostic[]>;
  getSourceFile(path: string): Promise<(NativeNode & { readonly text: string }) | undefined>;
};

export type NativeSourceApi = {
  createSnapshot(options: {
    fileSystem: unknown;
    createPrograms: readonly { rootFiles: readonly string[]; compilerOptions: { noLib: true; noResolve: true } }[];
  }): Promise<AsyncDisposable & {
    readonly operation: { readonly createdPrograms: readonly NativeProgram[] };
  }>;
};

export type NativeSourceReader = {
  api: NativeSourceApi;
  errorCategory: number;
  createFileSystem(files: readonly (readonly [string, string])[]): unknown;
  syntaxKind: Record<"ImportDeclaration" | "ModuleDeclaration" | "SourceKeyword" | "StringLiteral" | "WithKeyword", number>;
};

export async function readNativeSource(
  { api, errorCategory, createFileSystem, syntaxKind }: NativeSourceReader,
  path: string,
  text: string,
): Promise<{ text: string } | { diagnostic: NativeDiagnostic } | undefined> {
  await using snapshot = await api.createSnapshot({
    fileSystem: createFileSystem([[path, text]]),
    createPrograms: [{ rootFiles: [path], compilerOptions: { noLib: true, noResolve: true } }],
  });
  await using program = snapshot.operation.createdPrograms[0];
  if (!program) return undefined;
  const diagnostic = (await program.getSyntacticDiagnostics()).find(({ category }) => category === errorCategory);
  if (diagnostic) return { diagnostic };
  const source = await program.getSourceFile(path);
  if (!source) return undefined;

  // The native compiler strips a leading BOM before assigning AST offsets.
  const prefix = source.text !== text && text.startsWith("\uFEFF") ? "\uFEFF" : "";
  if (source.text !== text.slice(prefix.length)) return undefined;

  const spans: { start: number; end: number }[] = [];
  function visit(node: NativeNode): void {
    if (node.kind === syntaxKind.ImportDeclaration) {
      const clause = node.importClause;
      if (clause?.phaseModifier === syntaxKind.SourceKeyword && clause.name && !clause.namedBindings) {
        const keyword = clause.getChildren().find((child) => child.kind === syntaxKind.SourceKeyword);
        if (keyword) spans.push({ start: keyword.getStart(), end: keyword.end });
      }
    } else if (node.kind === syntaxKind.ModuleDeclaration && node.name?.kind === syntaxKind.StringLiteral && node.attributes) {
      const keyword = node.getChildren().find((child) => child.kind === syntaxKind.WithKeyword);
      if (keyword) spans.push({ start: keyword.getStart(), end: node.attributes.end });
    }
    node.forEachChild(visit);
  }
  visit(source);
  if (spans.length === 0) return undefined;

  let normalized = prefix;
  let cursor = 0;
  for (const { start, end } of spans.sort((first, second) => first.start - second.start)) {
    normalized += source.text.slice(cursor, start) + source.text.slice(start, end).replace(/[^\r\n\u2028\u2029]/g, " ");
    cursor = end;
  }
  return { text: normalized + source.text.slice(cursor) };
}
