// Dry-run verification: replay every applicable patch in memory, then syntax
// check each touched JavaScript file. Nothing under the Harness is written.
//
// Usage:
//   node scripts/verify-apply.mjs --aibase <path-to-node_modules/@deepseek-ai>
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ALL_PATCHES,
  applyReplacementsToText,
  findAiBase,
  patchAppliesHere,
  targetFiles,
} from "../lib/core.js";

const argv = process.argv.slice(2);
const aiBaseArg = (() => {
  const i = argv.indexOf("--aibase");
  return i >= 0 ? argv[i + 1] : null;
})();

function fileKeysOf(p) {
  return Array.isArray(p.file) ? p.file : [p.file];
}

function pathsOf(files, key) {
  const v = files[key];
  if (!v) return [];
  return Array.isArray(v) ? v.filter(Boolean) : [v];
}

const aiBase = aiBaseArg || findAiBase();
if (!aiBase) {
  console.error("no aiBase: pass --aibase <dir containing dsh-agent-instructions>");
  process.exit(2);
}

const files = targetFiles(aiBase);
const cache = new Map();
const touched = new Set();

function readText(fp) {
  if (cache.has(fp)) return cache.get(fp);
  let text = null;
  try {
    text = fs.readFileSync(fp, "utf8");
  } catch {
    text = null;
  }
  cache.set(fp, text);
  return text;
}

let appliedRules = 0;
for (const p of ALL_PATCHES) {
  if (!patchAppliesHere(p)) continue;
  let touchedHere = false;
  for (const key of fileKeysOf(p)) {
    for (const fp of pathsOf(files, key)) {
      const text = readText(fp);
      if (text === null) continue;
      const out = applyReplacementsToText(text, p, fp);
      if (out.changed) {
        cache.set(fp, out.text);
        touched.add(fp);
        touchedHere = true;
      }
    }
  }
  if (touchedHere) appliedRules += 1;
}

const jsFiles = [...touched].filter((fp) => /\.(js|mjs|cjs)$/i.test(fp));
const otherFiles = [...touched].filter((fp) => !/\.(js|mjs|cjs)$/i.test(fp));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-verify-"));
const failures = [];

for (const fp of jsFiles) {
  const rel = fp.replace(/[:\\/]+/g, "_");
  const out = path.join(tmpRoot, rel);
  fs.writeFileSync(out, cache.get(fp), "utf8");
  const mode = /\.(mjs)$/i.test(fp) ? [] : [];
  try {
    execFileSync(process.execPath, ["--check", out, ...mode], { stdio: "pipe" });
  } catch (err) {
    failures.push({ fp, error: String(err.stderr || err.message).slice(0, 600) });
  }
}

console.log(`aiBase        : ${aiBase}`);
console.log(`rules applied : ${appliedRules}`);
console.log(`files touched : ${touched.size}  (js: ${jsFiles.length}, other: ${otherFiles.length})`);
console.log(`tmp output    : ${tmpRoot}`);
console.log(`syntax fails  : ${failures.length}`);

for (const f of failures) {
  console.log(`\n--- ${f.fp}\n${f.error}`);
}

if (otherFiles.length) {
  console.log("\ntouched non-js files:");
  for (const f of otherFiles) console.log(`  ${f}`);
}

process.exit(failures.length ? 1 : 0);
