export function isIdentifierContinuation(value: string): boolean {
  return /[A-Za-z0-9_$\u0080-\uFFFF]/.test(value);
}

export function isEscapeStringPrefix(query: string, quote: number): boolean {
  const prefix = query[quote - 1];
  if (prefix !== "e" && prefix !== "E") return false;
  const before = query[quote - 2];
  return before === undefined || !isIdentifierContinuation(before);
}

export function isSqlWhitespace(char: string): boolean {
  return /[ \t\r\n\f\v]/.test(char);
}

function continuedQuote(query: string, start: number): number | undefined {
  let newline = false;
  let i = start;
  while (i < query.length) {
    if (query.startsWith("--", i)) {
      i = readLineComment(query, i);
      newline = true;
    } else if (isSqlWhitespace(query[i]!)) {
      if (query[i] === "\n" || query[i] === "\r") newline = true;
      i++;
    } else {
      return newline && query[i] === "'" ? i : undefined;
    }
  }
}

export function readSingleQuoted(
  query: string,
  start: number,
  escapeBackslash: boolean,
  onFragment?: (start: number, end: number) => void,
): { end: number; plain: boolean } {
  let plain = true;
  let i = start + 1;
  while (i < query.length) {
    if (escapeBackslash && query[i] === "\\") {
      plain = false;
      i += 2;
    } else if (query[i] === "'") {
      if (query[i + 1] === "'") { i += 2; continue; }
      onFragment?.(start, i + 1);
      // PostgreSQL keeps the original escape mode across newline-separated fragments.
      const next = continuedQuote(query, i + 1);
      if (next === undefined) return { end: i + 1, plain };
      plain = false;
      start = next;
      i = next + 1;
    } else {
      i++;
    }
  }
  onFragment?.(start, query.length);
  return { end: query.length, plain: false };
}

export function readQuotedIdentifier(query: string, start: number): number {
  let i = start + 1;
  while (i < query.length) {
    if (query[i] === '"') {
      if (query[i + 1] === '"') { i += 2; continue; }
      return i + 1;
    }
    i++;
  }
  return query.length;
}

export function readDollarQuoted(query: string, start: number): { end: number; tagLength: number } | null {
  let end = start + 1;
  if (query[end] !== "$" && !/[A-Za-z_\u0080-\uFFFF]/.test(query[end]!)) return null;
  while (end < query.length && /[A-Za-z0-9_\u0080-\uFFFF]/.test(query[end]!)) end++;
  if (query[end] !== "$") return null;
  const tag = query.slice(start, end + 1);
  const close = query.indexOf(tag, end + 1);
  return close === -1
    ? { end: query.length, tagLength: 0 }
    : { end: close + tag.length, tagLength: tag.length };
}

export function readLineComment(query: string, start: number): number {
  let i = start + 2;
  while (i < query.length && query[i] !== "\n" && query[i] !== "\r") i++;
  return Math.min(i + 1, query.length);
}

export function readBlockComment(query: string, start: number): number {
  let depth = 1;
  let i = start + 2;
  while (i < query.length && depth > 0) {
    if (query[i] === "/" && query[i + 1] === "*") { depth++; i += 2; continue; }
    if (query[i] === "*" && query[i + 1] === "/") { depth--; i += 2; continue; }
    i++;
  }
  return i;
}
