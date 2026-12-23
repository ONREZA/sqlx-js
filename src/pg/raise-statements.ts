import {
  isIdentifierContinuation,
  isSqlWhitespace,
  readBlockComment,
  readDollarQuoted,
  readLineComment,
  readQuotedIdentifier,
  readSingleQuoted,
} from "../sql-lex";

export type Token =
  | { kind: "string"; text: string; value: string }
  | { kind: "word" | "identifier" | "symbol" | "opaque"; text: string };

const WORD_START = /[A-Za-z_\u0080-\uFFFF]/;
const NON_EXCEPTION_LEVELS = new Set(["DEBUG", "LOG", "INFO", "NOTICE", "WARNING"]);

export function exceptionStatements(source: string, standardStrings = true): Array<{ valid: boolean; tokens: Token[] }> {
  const tokens = tokenize(source, standardStrings);
  const statements: Array<{ valid: boolean; tokens: Token[] }> = [];
  let depth = 0;
  let declaring = false;
  for (let index = 0; index < tokens.length; index++) {
    const current = tokens[index]!;
    if (current.kind === "symbol") {
      if (current.text === "(" || current.text === "[") depth++;
      else if (current.text === ")" || current.text === "]") depth = Math.max(0, depth - 1);
    }
    if (depth) continue;
    if (word(current, "BEGIN")) declaring = false;
    if (word(current, "DECLARE") && (statementStart(tokens, index)
      || (tokens[index - 2]?.text === ">" && tokens[index - 1]?.text === ">"))) {
      declaring = true;
    }
    if (declaring || !word(current, "RAISE") || !statementStart(tokens, index)) continue;
    // RAISE is unreserved and can also be an assignment target or a CASE result.
    const next = tokens[index + 1];
    if (next && ["=", ":=", "[", "."].includes(next.text)) continue;
    if (word(next, "ELSE") || word(next, "END") || word(next, "WHEN")) continue;
    const statement: Token[] = [current];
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

function statementStart(tokens: readonly Token[], index: number): boolean {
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
    if (isSqlWhitespace(char)) {
      index++;
      continue;
    }
    if (source.startsWith("--", index)) {
      index = readLineComment(source, index);
      continue;
    }
    if (source.startsWith("/*", index)) {
      index = readBlockComment(source, index);
      continue;
    }
    const escapedString = (char === "E" || char === "e") && source[index + 1] === "'";
    if (escapedString || char === "'") {
      const quote = escapedString ? index + 1 : index;
      const { end, plain } = readSingleQuoted(source, quote, escapedString || !standardStrings);
      const text = source.slice(index, end);
      tokens.push(plain
        ? { kind: "string", text, value: source.slice(quote + 1, end - 1).replaceAll("''", "'") }
        : { kind: "opaque", text });
      index = end;
      continue;
    }
    if (char === '"') {
      const end = readQuotedIdentifier(source, index);
      tokens.push({ kind: "identifier", text: source.slice(index, end) });
      index = end;
      continue;
    }
    if (char === "$") {
      const quoted = readDollarQuoted(source, index);
      if (quoted) {
        const { tagLength, end } = quoted;
        const text = source.slice(index, end);
        tokens.push(tagLength
          ? { kind: "string", text, value: text.slice(tagLength, -tagLength) }
          : { kind: "opaque", text });
        index = end;
        continue;
      }
    }
    if (WORD_START.test(char)) {
      let end = index + 1;
      while (end < source.length && isIdentifierContinuation(source[end]!)) end++;
      tokens.push({ kind: "word", text: source.slice(index, end) });
      index = end;
      continue;
    }
    if (source.startsWith(":=", index)) {
      tokens.push({ kind: "symbol", text: ":=" });
      index += 2;
      continue;
    }
    const kind = ",;=()[]".includes(char) ? "symbol" : "opaque";
    tokens.push({ kind, text: char });
    index++;
  }
  return tokens;
}

export function word(token: Token | undefined, expected: string): boolean {
  return token?.kind === "word" && token.text.toUpperCase() === expected;
}
