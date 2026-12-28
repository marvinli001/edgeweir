// Run in the build stage, before the application dependencies are bundled away.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , npmReport, goDir, root = "/"] = process.argv;
const nodeDir = join(root, "usr/local");
const read = (file) => readFileSync(file, "utf8");
const names = (dir) =>
  readdirSync(dir, { withFileTypes: true })
    .filter(
      (f) => f.isFile() && /^(licen[cs]e|copyright|copying|notice|unlicense|ofl)/i.test(f.name),
    )
    .map((f) => f.name)
    .sort();

const entries = new Map();
function include(id, license, texts) {
  assert(typeof license === "string" && license && !/unknown|unlicensed/i.test(license), id);
  assert(texts.length && texts.some((text) => text.trim().length > 180), `No license for ${id}`);
  for (const text of texts) {
    assert(text.trim() && !/^\s*<(?:!doctype|html)/i.test(text), `Invalid text for ${id}`);
  }
  const body = texts.join("\n\n");
  const sha256 = createHash("sha256").update(body).digest("hex");
  const entry = { id, license, sha256, body };
  if (entries.has(id)) assert.deepEqual(entries.get(id), entry);
  entries.set(id, entry);
}

// Exact package versions whose tarballs omit the license file. Sources are in docker/licenses.
const supplements = {
  "@better-auth/utils@0.5.0": ["better-auth"],
  "@better-auth/utils@0.5.1": ["better-auth"],
  "@bufbuild/protobuf@2.15.0": ["protobuf-es", "protobuf"],
  "@connectrpc/connect@2.2.0": ["connect-es"],
  "@connectrpc/connect-node@2.2.0": ["connect-es"],
  "drizzle-orm@0.45.3": ["drizzle-orm"],
  "spdx-exceptions@2.5.0": ["CC-BY-3.0"],
  "spdx-license-ids@3.0.23": ["CC0-1.0"],
  "@npmcli/agent@4.0.2": ["ISC"],
  "@sigstore/verify@3.1.1": ["sigstore"],
};
function npmPackage(dir) {
  const pkg = JSON.parse(read(join(dir, "package.json")));
  const id = `${pkg.name}@${pkg.version}`;
  const texts = names(dir).map((name) => read(join(dir, name)));
  if (id === "pgpass@1.0.5" || id === "pg-types@2.2.0") {
    const license = read(join(dir, "README.md")).split(/^## license\s*$/im)[1];
    assert(license?.includes("Permission is hereby granted"), id);
    texts.push(license);
  }
  for (const key of supplements[id] ?? []) texts.push(read(`docker/licenses/${key}.txt`));
  if (id === "spdx-exceptions@2.5.0") texts.unshift(pkg.author);
  if (id === "@npmcli/agent@4.0.2") texts.unshift(`Package author: ${pkg.author}`);
  const license = pkg.license ?? (pkg.licenses?.length === 1 && pkg.licenses[0].type);
  include(`npm:${id}`, license === "Apache 2.0" ? "Apache-2.0" : license, texts);
}

const dependencies = Object.values(JSON.parse(read(npmReport))).flat();
assert(dependencies.length > 0);
for (const dep of dependencies) {
  for (const path of dep.paths) npmPackage(path);
  for (const v of dep.versions) assert(entries.has(`npm:${dep.name}@${v}`));
}

// The pinned official Node image also ships npm, its bundled dependencies, Yarn and Corepack.
include(`node:${process.version}`, "MIT and bundled licenses", [read(join(nodeDir, "LICENSE"))]);
npmPackage(join(root, readlinkSync(join(nodeDir, "bin/yarn")), "../.."));
for (const tool of ["npm", "corepack"]) {
  const dir = join(nodeDir, "lib/node_modules", tool);
  npmPackage(dir);
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (f.name !== "package.json" || !f.isFile()) continue;
    if (dir !== f.parentPath && /\/node_modules\/(?:@[^/]+\/)?[^/]+$/.test(f.parentPath)) {
      npmPackage(f.parentPath);
    }
  }
}
include("tini:0.19.0", "MIT", [read("docker/licenses/tini.txt")]);

const build = read(join(goDir, "build.txt"));
const runtime = build.split("\n")[0].split(/\s+/).at(-1);
assert(runtime.startsWith("go1."));
include(`go:${runtime}`, "BSD-3-Clause", [read(join(goDir, "LICENSE"))]);
const modules = [...build.matchAll(/^\s*dep\s+(\S+)\s+(\S+)/gm)];
assert(modules.length > 0);
for (const [, name, version] of modules) {
  const dir = join(goDir, `${name}@${version}`);
  const texts = names(dir).map((file) => read(join(dir, file)));
  const license = texts.find((text) => text.includes("Apache License"))
    ? "Apache-2.0"
    : texts.some((text) => text.includes("Permission is hereby granted"))
      ? "MIT"
      : texts.some(
            (text) =>
              /Redistribution and use in source and binary forms/.test(text) &&
              /Neither the name/.test(text),
          )
        ? "BSD-3-Clause"
        : null;
  include(`go:${name}@${version}`, license, texts);
}

const files = [];
const index = [];
for (const key of [...entries.keys()].sort()) {
  const { body, ...meta } = entries.get(key);
  files.push(`=== ${meta.id} (${meta.license}) ===\n${body}\n\n`);
  index.push(meta);
}
writeFileSync("THIRD-PARTY-NOTICES", files.join(""));
writeFileSync("THIRD-PARTY-NOTICES.json", JSON.stringify(index, null, 2));
console.log(`Included ${index.length} third-party notices`);
