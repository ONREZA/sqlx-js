export type Token =
  | { kind: "string"; text: string; value: string }
  | { kind: "word" | "identifier" | "symbol" | "opaque"; text: string };

const DOLLAR_QUOTE_DELIMITER = /^\$(?:[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_\u0080-\u{10FFFF}]*)?\$/u;
const WORD_START = /[A-Za-z_\u0080-\u{10FFFF}]/u;
const WORD_CONTINUE = /[A-Za-z0-9_$\u0080-\u{10FFFF}]/u;
const NON_EXCEPTION_LEVELS = new Set(["DEBUG", "LOG", "INFO", "NOTICE", "WARNING"]);

export function exceptionStatements(source: string, standardStrings = true): Array<{ valid: boolean; tokens: Token[] }> {
  const tokens = tokenize(source, standardStrings);
  const statements: Array<{ valid: boolean; tokens: Token[] }> = [];
  for (let index = 0; index < tokens.length; index++) {
    if (!word(tokens[index], "RAISE") || !raiseStatementBoundary(tokens, index)) continue;
    const statement: Token[] = [tokens[index]!];
    const closings: string[] = [];
    let valid = true;
    let terminated = false;
    for (index++; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (token.kind === "symbol") {
        if (token.text === "(") closings.push(")");
        else if (token.text === "[") closings.push("]");
        else if (token.text === ")" || token.text === "]") {
          if (closings.pop() !== token.text) valid = false;
        } else if (token.text === ";" && closings.length === 0) {
          terminated = true;
          break;
        }
      }
      statement.push(token);
    }
    const level = statement[1]?.kind === "word" ? statement[1].text.toUpperCase() : undefined;
    if (level && NON_EXCEPTION_LEVELS.has(level)) continue;
    statements.push({
      valid: valid && terminated && closings.length === 0,
      tokens: statement,
    });
  }
  return statements;
}

function raiseStatementBoundary(tokens: readonly Token[], index: number): boolean {
  if (index === 0) return true;
  const previous = tokens[index - 1];
  return (previous?.kind === "symbol" && previous.text === ";")
    || word(previous, "BEGIN")
    || word(previous, "THEN")
    || word(previous, "ELSE")
    || word(previous, "LOOP");
}

function tokenize(source: string, standardStrings: boolean): Token[] {
  const tokens: Token[] = [];
  for (let index = 0; index < source.length;) {
    const char = source[index]!;
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (source.startsWith("--", index)) {
      index = source.indexOf("\n", index + 2);
      if (index === -1) break;
      continue;
    }
    if (source.startsWith("/*", index)) {
      index = skipBlockComment(source, index);
      continue;
    }
    const escapedString = (char === "E" || char === "e") && source[index + 1] === "'";
    if (escapedString || char === "'") {
      const string = readQuotedString(source, escapedString ? index + 1 : index, escapedString || !standardStrings);
      tokens.push(string.opaque
        ? { kind: "opaque", text: source.slice(index, string.end) }
        : { kind: "string", text: source.slice(index, string.end), value: string.value });
      index = string.end;
      continue;
    }
    if (char === '"') {
      const end = skipQuotedIdentifier(source, index);
      tokens.push({ kind: "identifier", text: source.slice(index, end) });
      index = end;
      continue;
    }
    if (char === "$") {
      const delimiter = source.slice(index).match(DOLLAR_QUOTE_DELIMITER)?.[0];
      if (delimiter) {
        const close = source.indexOf(delimiter, index + delimiter.length);
        const end = close === -1 ? source.length : close + delimiter.length;
        tokens.push({ kind: "opaque", text: source.slice(index, end) });
        index = end;
        continue;
      }
    }
    if (WORD_START.test(char)) {
      let end = index + 1;
      while (end < source.length && WORD_CONTINUE.test(source[end]!)) end++;
      tokens.push({ kind: "word", text: source.slice(index, end) });
      index = end;
      continue;
    }
    const kind = ",;=()[]".includes(char) ? "symbol" : "opaque";
    tokens.push({ kind, text: char });
    index++;
  }
  return tokens;
}

function skipBlockComment(source: string, start: number): number {
  let depth = 1;
  let index = start + 2;
  while (index < source.length && depth > 0) {
    if (source.startsWith("/*", index)) {
      depth++;
      index += 2;
    } else if (source.startsWith("*/", index)) {
      depth--;
      index += 2;
    } else {
      index++;
    }
  }
  return index;
}

function readQuotedString(
  source: string,
  start: number,
  escapes: boolean,
): { value: string; end: number; opaque: boolean } {
  let value = "";
  let index = start + 1;
  let opaque = false;
  while (index < source.length) {
    if (escapes && source[index] === "\\" && index + 1 < source.length) {
      opaque = true;
      value += source[index + 1]!;
      index += 2;
      continue;
    }
    if (source[index] === "'") {
      if (source[index + 1] === "'") {
        value += "'";
        index += 2;
        continue;
      }
      // PostgreSQL keeps the original escape mode across newline-separated string fragments.
      const next = continuedQuote(source, index + 1);
      if (next !== undefined) {
        opaque = true;
        index = next + 1;
        continue;
      }
      return { value, end: index + 1, opaque };
    }
    value += source[index]!;
    index++;
  }
  return { value, end: source.length, opaque: true };
}

function continuedQuote(source: string, start: number): number | undefined {
  let newline = false;
  for (let index = start; index < source.length; index++) {
    const char = source[index]!;
    if (char === "\n" || char === "\r") newline = true;
    else if (source.startsWith("--", index)) {
      while (index + 1 < source.length && !/[\r\n]/.test(source[index + 1]!)) index++;
    } else if (!/[ \t\f\v]/.test(char)) {
      return newline && char === "'" ? index : undefined;
    }
  }
}

function skipQuotedIdentifier(source: string, start: number): number {
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === '"') {
      if (source[index + 1] === '"') index += 2;
      else return index + 1;
    } else {
      index++;
    }
  }
  return source.length;
}

export function word(token: Token | undefined, expected: string): boolean {
  return token?.kind === "word" && token.text.toUpperCase() === expected;
}
