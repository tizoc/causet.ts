// Runs the guide's TypeScript examples, as rustdoc runs the Rust port's and
// mdx the OCaml port's. The guide's pages are in their own repository and
// show each example here by the name above it; this keeps every one of
// them compiling and passing.
//
// Each `guide/<page>.md` holds fenced `ts` blocks, each preceded by
// `<!-- snippet: NAME -->`. Every block is a module of its own: it is
// written under `.doctest/`, inside this package so that it imports
// `causet`, `causet/test` and the rest by their published names. All of
// them are type-checked together, then each is run with Node; a failed
// assertion or an uncaught error fails it. A block's info string may say
// `ts,ignore` (an excerpt: type-checked, not run) or `ts,compile_fail` (it
// must not type-check: how a guarantee of the types is shown). As in
// rustdoc, a line that starts with `# ` (or is `#` alone) runs but is not
// shown in the guide: how an example repeats the definitions an earlier one
// showed. A line starting `##` keeps one `#`.
//
// Usage: node scripts/doctest.ts [page ...]

import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const guide = join(root, "guide");
// Each run writes under a folder of its own, so runs at the same time
// cannot remove each other's files.
const work = join(root, ".doctest", `run-${process.pid}`);

interface Example {
  readonly page: string;
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly mode: "run" | "ignore" | "compile_fail";
  readonly code: string;
}

function examplesOf(page: string): Example[] {
  const lines = readFileSync(join(guide, `${page}.md`), "utf8").split("\n");
  const examples: Example[] = [];
  for (let i = 0; i < lines.length; i++) {
    const marker = /^<!-- snippet: (.+?) -->$/.exec(lines[i]?.trim() ?? "");
    if (!marker) continue;
    const name = marker[1] ?? "";
    let j = i + 1;
    while (j < lines.length && (lines[j]?.trim() === "" || lines[j]?.trim().startsWith("<!--")))
      j++;
    const fence = /^```(.*)$/.exec(lines[j] ?? "");
    if (!fence) throw new Error(`guide/${page}.md:${i + 1}: snippet ${name} has no code block`);
    const flags = (fence[1] ?? "").split(",").map((f) => f.trim());
    const mode = flags.includes("compile_fail")
      ? "compile_fail"
      : flags.includes("ignore")
        ? "ignore"
        : "run";
    const start = j + 1;
    let end = start;
    while (end < lines.length && lines[end]?.trimEnd() !== "```") end++;
    if (end === lines.length) throw new Error(`guide/${page}.md: snippet ${name} is not closed`);
    const file = join(work, `${page}--${name}.ts`);
    examples.push({
      page,
      name,
      file,
      line: start + 1,
      mode,
      code: lines.slice(start, end).map(unhide).join("\n"),
    });
    i = end;
  }
  return examples;
}

// A line as the module has it: hidden lines lose their `# `.
function unhide(line: string): string {
  const t = line.trimStart();
  const indent = line.slice(0, line.length - t.length);
  if (t === "#") return "";
  if (t.startsWith("# ")) return indent + t.slice(2);
  if (t.startsWith("##")) return indent + t.slice(1);
  return line;
}

// Type-checks `files` with the package's settings; returns the files that
// have errors, and the compiler's output.
function typecheck(files: readonly string[]): { failing: Set<string>; output: string } {
  if (files.length === 0) return { failing: new Set(), output: "" };
  const config = join(work, "tsconfig.json");
  writeFileSync(
    config,
    JSON.stringify({
      extends: "../../tsconfig.json",
      compilerOptions: { noEmit: true, composite: false, declaration: false, rootDir: "../.." },
      include: [],
      files: files.map((f) => f.slice(work.length + 1)),
    }),
  );
  const tsc = join(root, "..", "..", "node_modules", ".bin", "tsc");
  const result = spawnSync(tsc, ["-p", config, "--pretty", "false"], {
    encoding: "utf8",
    cwd: work,
  });
  const output = `${result.stdout}${result.stderr}`;
  // Each error starts with its file's path, relative to `work`.
  const failing = new Set<string>();
  for (const line of output.split("\n")) {
    const at = /^(.+?)\(\d+,\d+\): error /.exec(line);
    if (at?.[1]) failing.add(join(work, at[1]));
  }
  if (result.status !== 0 && failing.size === 0) failing.add("(the compiler)");
  return { failing, output };
}

const pages = process.argv.slice(2).length
  ? process.argv.slice(2)
  : readdirSync(guide)
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.slice(0, -3))
      .sort();

rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const examples = pages.flatMap(examplesOf);
for (const e of examples) writeFileSync(e.file, `${e.code}\n`);

const problems: string[] = [];
const where = (e: Example) => `guide/${e.page}.md:${e.line} (${e.name})`;

// The examples that must compile are checked together; each one that must
// not is checked alone, so its errors are its own.
const compiled = examples.filter((e) => e.mode !== "compile_fail");
const checked = typecheck(compiled.map((e) => e.file));
for (const e of compiled) {
  if (checked.failing.has(e.file)) problems.push(`${where(e)} does not type-check`);
}
if (checked.failing.size > 0) problems.push(checked.output.trim());
for (const e of examples.filter((x) => x.mode === "compile_fail")) {
  if (typecheck([e.file]).failing.size === 0)
    problems.push(`${where(e)} type-checks, but is marked compile_fail`);
}

for (const e of examples.filter((x) => x.mode === "run")) {
  const run = spawnSync(process.execPath, [e.file], { encoding: "utf8", cwd: root });
  if (run.status !== 0) problems.push(`${where(e)} fails:\n${run.stderr.trim()}`);
}

if (problems.length > 0) {
  console.error(problems.join("\n\n"));
  process.exit(1);
}
console.log(`${examples.length} guide examples pass (${pages.length} pages)`);
rmSync(work, { recursive: true, force: true });
