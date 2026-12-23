import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const revisions = {
  16: "177bff2247ccb943668adfdf7d9590341eb42629",
  17: "d3f0314b61a2492d212fa1f97dca80389d0842b2",
  18: "d41f45c1e2586f719e3022b5aa25f0b1a425cbb1",
  19: "8df036f6c665a63332544d2c855bfb25e804cc41",
};

function upstream(revision, path) {
  return execFileSync("gh", [
    "api", `repos/postgres/postgres/contents/${path}?ref=${revision}`,
    "-H", "Accept: application/vnd.github.raw+json",
  ], { encoding: "utf8" });
}

const codes = new Map();
for (const [major, revision] of Object.entries(revisions)) {
  const seen = new Set();
  for (const line of upstream(revision, "src/backend/utils/errcodes.txt").split("\n")) {
    if (!line.trim() || line.startsWith("#") || line.startsWith("Section:")) continue;
    const match = /^([0-9A-Z]{5})\s+([EWS])\s+\w+(?:\s+([a-z0-9_]+))?\s*$/.exec(line);
    if (!match) throw new Error(`Unexpected PostgreSQL ${major} errcodes entry: ${line}`);
    const [, code, type, name] = match;
    // generate-plerrcodes.pl includes only named errors. For RAISE,
    // plpgsql_recognize_err_condition picks the first match in file order.
    if (type !== "E" || !name || seen.has(name)) continue;
    seen.add(name);
    if (codes.has(name) && codes.get(name) !== code) {
      throw new Error(`PostgreSQL ${major} changed ${name} from ${codes.get(name)} to ${code}`);
    }
    codes.set(name, code);
  }
  if (!seen.size) throw new Error(`Missing PostgreSQL ${major} conditions`);
}

const rows = [...codes.keys()].sort().map((name) => `  ["${name}", "${codes.get(name)}"],`);
writeFileSync(new URL("../src/pg/condition-codes.ts", import.meta.url), `// Generated from PostgreSQL ${Object.keys(revisions).join(", ")} src/backend/utils/errcodes.txt.
// Regenerate with node scripts/generate-condition-codes.mjs
/*
${upstream(Object.values(revisions).at(-1), "COPYRIGHT").trimEnd()}
*/

const conditionCodes = new Map<string, string>([
${rows.join("\n")}
]);

export function conditionSqlState(name: string): string | undefined {
  return conditionCodes.get(name);
}
`);
