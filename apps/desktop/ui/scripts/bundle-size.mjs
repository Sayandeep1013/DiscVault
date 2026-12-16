// The desktop UI bundle against its budget (ARCHITECTURE §5.3): JS + CSS in
// dist/ before compression <= 1.5 MB, fonts <= 600 KB. Prints a table, adds it
// to the GitHub step summary, writes dist-size.json, and fails over budget.
import { appendFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = join(root, "dist");
const MB = 1024 * 1024;
const BUDGET = { code: 1.5 * MB, fonts: 600 * 1024 };
const FONT = new Set([".woff2", ".woff", ".ttf", ".otf"]);

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
}

const files = walk(dist).map((p) => ({ path: relative(dist, p).replaceAll("\\", "/"), bytes: statSync(p).size, ext: extname(p) }));
const sum = (pred) => files.filter(pred).reduce((n, f) => n + f.bytes, 0);
const result = {
  js: sum((f) => f.ext === ".js"),
  css: sum((f) => f.ext === ".css"),
  fonts: sum((f) => FONT.has(f.ext)),
  total: sum(() => true),
  files,
};
result.code = result.js + result.css;

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const lines = [
  "| Desktop UI bundle | Size | Budget |",
  "|---|---|---|",
  `| JS | ${kb(result.js)} | |`,
  `| CSS | ${kb(result.css)} | |`,
  `| JS + CSS | ${kb(result.code)} | ${kb(BUDGET.code)} |`,
  `| Fonts | ${kb(result.fonts)} | ${kb(BUDGET.fonts)} |`,
  `| All of dist/ | ${kb(result.total)} | |`,
];
const table = `${lines.join("\n")}\n`;
console.log(table);
for (const f of files) console.log(`  ${f.path}  ${kb(f.bytes)}`);
writeFileSync(join(root, "dist-size.json"), JSON.stringify(result, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);

const over = [];
if (result.code > BUDGET.code) over.push(`JS + CSS ${kb(result.code)} > ${kb(BUDGET.code)}`);
if (result.fonts > BUDGET.fonts) over.push(`fonts ${kb(result.fonts)} > ${kb(BUDGET.fonts)}`);
if (over.length) {
  console.error(`Over budget: ${over.join("; ")}`);
  process.exit(1);
}
