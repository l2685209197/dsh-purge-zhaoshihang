// Read-only drift probe for the patch table.
//
// Nothing is written to disk: the host sources are read once, patched in
// memory in ALL_PATCHES order (some rules chain — a later anchor only exists
// after an earlier rule ran), and then classified.
//
// Usage:
//   node scripts/probe-patches.mjs --aibase <path-to-node_modules/@deepseek-ai>
//   node scripts/probe-patches.mjs --aibase <path> --json
//
// Kinds:
//   applicable  – anchor still present, rule can be applied as-is
//   drift       – file exists, but no anchor and no marker: host source moved
//   already     – markers present before the rule ran (host already patched)
//   missing_file– none of the target files exist on this host
//   na          – the rule does not target this surface at all
import fs from "node:fs";
import {
  ALL_PATCHES,
  applyReplacementsToText,
  findAiBase,
  patchAppliesHere,
  patchStatus,
  targetFiles,
} from "../lib/core.js";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const aiBaseArg = (() => {
  const i = argv.indexOf("--aibase");
  return i >= 0 ? argv[i + 1] : null;
})();

const asLf = (s) => String(s).replace(/\r\n/g, "\n");

function fileKeysOf(p) {
  return Array.isArray(p.file) ? p.file : [p.file];
}

function pathsOf(files, key) {
  const v = files[key];
  if (!v) return [];
  return Array.isArray(v) ? v.filter(Boolean) : [v];
}

function markersHit(text, p) {
  const hay = asLf(text);
  if (Array.isArray(p.forbid) && p.forbid.some((m) => hay.includes(asLf(m)))) return false;
  if (Array.isArray(p.markers) && p.markers.length > 0) {
    const match = p.markersAny ? "some" : "every";
    return p.markers[match]((m) => hay.includes(asLf(m)));
  }
  if (p.marker) return hay.includes(asLf(p.marker));
  if (typeof p.replace === "string" && p.replace.length > 0) {
    return hay.includes(asLf(p.replace).split("\n")[0].slice(0, 60));
  }
  return false;
}

const aiBase = aiBaseArg || findAiBase();
if (!aiBase) {
  console.error("no aiBase: pass --aibase <dir containing dsh-agent-instructions>");
  process.exit(2);
}

const files = targetFiles(aiBase);
const cache = new Map(); // fp -> current (in-memory) text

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

const rows = [];
const settled = await patchStatus(aiBase);

for (const p of ALL_PATCHES) {
  if (!patchAppliesHere(p)) {
    rows.push({ id: p.id, name: p.name, kind: "na", optional: !!p.optional, file: p.file });
    continue;
  }

  // patchStatus knows about soft-settle rules and marker fallbacks that the
  // in-memory replay below does not model; trust it for "already in place".
  if (settled[p.id] === "applied") {
    rows.push({
      id: p.id,
      name: p.name,
      kind: "already",
      optional: !!p.optional,
      file: p.file,
    });
    continue;
  }

  let sawFile = false;
  let appliedNow = 0;
  let already = 0;
  const edited = [];

  for (const key of fileKeysOf(p)) {
    for (const fp of pathsOf(files, key)) {
      const text = readText(fp);
      if (text === null) continue;
      sawFile = true;

      if (markersHit(text, p)) {
        already += 1;
        continue;
      }

      let out;
      try {
        out = applyReplacementsToText(text, p, fp);
      } catch (err) {
        rows.push({
          id: p.id,
          name: p.name,
          kind: "drift",
          optional: !!p.optional,
          file: p.file,
          error: err.message,
        });
        out = null;
        sawFile = false;
        break;
      }
      if (out.changed) {
        cache.set(fp, out.text);
        edited.push(fp);
        appliedNow += 1;
      }
    }
  }

  let kind;
  if (!sawFile) kind = "missing_file";
  else if (appliedNow > 0) kind = "applicable";
  else if (already > 0) kind = "already";
  else kind = p.softSettle ? "na" : "drift"; // migration-only rules are no-ops on a clean host

  rows.push({ id: p.id, name: p.name, kind, optional: !!p.optional, file: p.file, edited });
}

if (asJson) {
  console.log(JSON.stringify({ aiBase, rows }, null, 2));
  process.exit(0);
}

const buckets = new Map();
for (const r of rows) {
  if (!buckets.has(r.kind)) buckets.set(r.kind, []);
  buckets.get(r.kind).push(r);
}

console.log(`aiBase : ${aiBase}`);
console.log(`patches: ${rows.length}`);
for (const k of ["drift", "applicable", "already", "missing_file", "na"]) {
  console.log(`${k.padEnd(13)}: ${buckets.get(k)?.length ?? 0}`);
}

for (const k of ["drift", "missing_file"]) {
  const list = buckets.get(k) || [];
  if (!list.length) continue;
  console.log(`\n== ${k} ==`);
  for (const r of list) {
    const file = Array.isArray(r.file) ? r.file.join(",") : r.file;
    console.log(
      `  #${String(r.id).padStart(3)} ${r.name.padEnd(38)} [${file}]  ${r.optional ? "optional" : "REQUIRED"}`,
    );
  }
}
