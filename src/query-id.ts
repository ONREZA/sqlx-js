import { createHash } from "node:crypto";
import {
  isEscapeStringPrefix,
  isIdentifierContinuation,
  isSqlWhitespace,
  readBlockComment,
  readDollarQuoted,
  readLineComment,
  readQuotedIdentifier,
  readSingleQuoted,
} from "./sql-lex";

export function queryId(query: string): string {
  return createHash("sha256").update(normalizeQuery(query)).digest("hex").slice(0, 16);
}

function normalizeQuery(query: string): string {
  let out = "";
  let pendingSpace = false;
  let i = 0;

  const emit = (text: string) => {
    if (pendingSpace && out.length > 0) out += " ";
    out += text;
    pendingSpace = false;
  };

  const markSpace = () => {
    if (out.length > 0) pendingSpace = true;
  };

  const emitFragment = (start: number, end: number) => {
    // A newline joins string fragments in PostgreSQL. A space alone does not.
    if (start !== i) out += "\n";
    emit(query.slice(start, end));
  };

  while (i < query.length) {
    const ch = query[i]!;
    if (isSqlWhitespace(ch)) {
      markSpace();
      i++;
      continue;
    }
    if (ch === "-" && query[i + 1] === "-") {
      i = readLineComment(query, i);
      markSpace();
      continue;
    }
    if (ch === "/" && query[i + 1] === "*") {
      i = readBlockComment(query, i);
      markSpace();
      continue;
    }
    if (ch === "'") {
      i = readSingleQuoted(query, i, isEscapeStringPrefix(query, i), emitFragment).end;
      continue;
    }
    if (ch === "\"") {
      const next = readQuotedIdentifier(query, i);
      emit(query.slice(i, next));
      i = next;
      continue;
    }
    if (ch === "$") {
      const quoted = i === 0 || !isIdentifierContinuation(query[i - 1]!) ? readDollarQuoted(query, i) : null;
      if (quoted) {
        emit(query.slice(i, quoted.end));
        i = quoted.end;
        continue;
      }
    }
    emit(ch);
    i++;
  }
  return out;
}
