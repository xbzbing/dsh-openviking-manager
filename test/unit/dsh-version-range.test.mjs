/**
 * Locks the DSH compatibility declaration against the versions this repository
 * actually builds and tests against.
 *
 * dsh refuses to start a plugin whose declared range excludes the running
 * runtime: the profile boots, the plugin stays installed, and the row is
 * denied with "it stays installed but profile startup denies it". That is a
 * silent-looking total outage of this plugin, and it happens purely from
 * metadata drift — 0.4.0 declared `<0.2.0` and was denied on dsh 0.2.1-alpha.2,
 * and `<0.3.0-0` denied 0.3.0-alpha.1.
 *
 * The invariant enforced here: one declared range, identical in `engines.dsh`
 * and every `@deepseek-ai/dsh*` peer, that starts at the oldest supported
 * runtime and stays open-ended so a newer host is never denied by metadata.
 * `engines.dsh` alone decides loading when it is present.
 *
 * `devDependencies` pin the compile/test baseline, which may be older than the
 * supported floor and therefore is not required to satisfy the range.
 *
 * The range parser deliberately supports only the `>=A <B` form this manifest
 * uses and throws on anything else, so a rewrite to unsupported syntax fails
 * loudly instead of passing unverified. The comparator is itself checked
 * against the semver.org precedence chain below, so it needs no dependency.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../..", import.meta.url));

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value).trim());
  if (match === null) throw new Error(`unsupported version "${value}"`);
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] === undefined ? [] : match[4].split("."),
  };
}

function compareIdentifiers(left, right) {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) return Math.sign(Number(left) - Number(right));
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

/** Semver precedence: core numerically, then "no prerelease" outranks one. */
function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return Math.sign(a.core[index] - b.core[index]);
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const l = a.prerelease[index];
    const r = b.prerelease[index];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const order = compareIdentifiers(l, r);
    if (order !== 0) return order;
  }
  return 0;
}

/** `>=A <B` (or `>=A`); any other syntax is a hard failure, not a guess. */
function parseRange(range) {
  const parts = String(range).trim().split(/\s+/);
  const lower = parts[0] ?? "";
  if (!lower.startsWith(">=")) {
    throw new Error(`unsupported range "${range}": extend parseRange() in this test before using another form`);
  }
  if (parts.length > 2) throw new Error(`unsupported range "${range}": at most two comparators are understood`);
  const bounds = { min: lower.slice(2) };
  if (parts.length === 2) {
    const upper = parts[1];
    if (!upper.startsWith("<")) throw new Error(`unsupported range "${range}": second comparator must be "<"`);
    bounds.max = upper.slice(1);
  }
  parseVersion(bounds.min);
  if (bounds.max !== undefined) parseVersion(bounds.max);
  return bounds;
}

function satisfies(version, range) {
  const { min, max } = parseRange(range);
  if (compareVersions(version, min) < 0) return false;
  if (max !== undefined && compareVersions(version, max) >= 0) return false;
  return true;
}

async function manifest() {
  return JSON.parse(await readFile(join(root, "package.json"), "utf8"));
}

function dshPeerNames(dependencies) {
  return Object.keys(dependencies).filter(
    (name) => name === "@deepseek-ai/dsh" || name.startsWith("@deepseek-ai/dsh-"),
  );
}

test("version comparator follows the semver.org precedence chain", () => {
  const chain = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
    "1.0.1",
    "1.1.0",
    "2.0.0",
  ];
  for (let index = 1; index < chain.length; index += 1) {
    const lower = chain[index - 1];
    const upper = chain[index];
    assert.equal(compareVersions(lower, upper), -1, `${lower} must precede ${upper}`);
    assert.equal(compareVersions(upper, lower), 1, `${upper} must follow ${lower}`);
  }
  assert.equal(compareVersions("0.2.1-alpha.2", "0.2.1-alpha.2"), 0);
  assert.equal(compareVersions("0.2.1-alpha.2", "0.2.1"), -1, "a prerelease precedes its own release");
  // Build metadata never participates in precedence.
  assert.equal(compareVersions("0.2.1-alpha.2+build.7", "0.2.1-alpha.2"), 0);
});

test("every @deepseek-ai/dsh peer declares one shared range, identical to engines.dsh", async () => {
  const pkg = await manifest();
  const names = dshPeerNames(pkg.peerDependencies);
  assert.ok(names.length > 0, "the manifest must declare @deepseek-ai/dsh* peers");

  const ranges = new Set(names.map((name) => pkg.peerDependencies[name]));
  assert.equal(
    ranges.size,
    1,
    `every @deepseek-ai/dsh* peer must share one range, found ${JSON.stringify([...ranges])}`,
  );
  const [range] = [...ranges];
  assert.equal(
    pkg.engines.dsh,
    range,
    "engines.dsh must match the peer range so the declared floor cannot drift from the enforced one",
  );
  assert.ok(
    names.includes("@deepseek-ai/dsh-host-webserver"),
    "the host webserver peer must stay declared: the manager registers routes through it",
  );
});

test("every @deepseek-ai/dsh* devDependency is pinned to one compile baseline", async () => {
  const pkg = await manifest();
  const names = dshPeerNames(pkg.devDependencies);
  assert.ok(names.length > 0, "the manifest must pin @deepseek-ai/dsh* devDependencies");

  const pinned = new Set(names.map((name) => pkg.devDependencies[name]));
  assert.equal(
    pinned.size,
    1,
    `every @deepseek-ai/dsh* devDependency must be pinned to one version, found ${JSON.stringify([...pinned])}`,
  );
  const [baseline] = [...pinned];
  parseVersion(baseline);
});

test("the declared range starts at the supported floor and stays open-ended", async () => {
  const pkg = await manifest();
  const range = pkg.engines.dsh;
  const { min, max } = parseRange(range);

  assert.equal(min, "0.2.2-rc.5", `"${range}" must start at the supported floor 0.2.2-rc.5`);
  assert.equal(
    max,
    undefined,
    `"${range}" must not cap a newer runtime: "<0.3.0-0" denied 0.3.0-alpha.1`,
  );

  // Every runtime above the floor is claimed, prereleases included; DSH matches
  // with includePrerelease, so 0.3.0-alpha.1 must satisfy the range.
  for (const version of [
    "0.2.2-rc.5",
    "0.2.2",
    "0.2.3-alpha.4",
    "0.3.0-alpha.1",
    "0.3.0",
    "0.4.0",
    "1.0.0",
  ]) {
    assert.ok(
      satisfies(version, range),
      `"${range}" must accept ${version}, but rejected it`,
    );
  }

  for (const version of ["0.2.2-rc.4", "0.2.2-alpha.1", "0.2.1", "0.1.6-alpha.2"]) {
    assert.equal(
      satisfies(version, range),
      false,
      `"${range}" must not claim ${version}: it is below the supported floor`,
    );
  }
});

function nodeMatrix(text) {
  const line = /^\s*node:\s*\[([^\]]*)\]\s*$/m.exec(text);
  assert.ok(line, "the CI workflow must declare a node matrix");
  const entries = [...line[1].matchAll(/['"]([^'"]+)['"]/g)].map(match => match[1]);
  assert.ok(entries.length > 0, "the node matrix must not be empty");
  return entries;
}

function nodeMajor(entry) {
  const match = /^(\d+)\.x$/.exec(entry);
  assert.ok(match, `node matrix entry "${entry}" must be a major line like 24.x`);
  return Number(match[1]);
}

test("Node floor and CI matrix cover the supported runtimes", async () => {
  const pkg = await manifest();
  assert.equal(pkg.engines.node, ">=24.9.0");
  const floor = parseVersion(pkg.engines.node.slice(2));
  const ci = await readFile(join(root, ".github/workflows/ci.yml"), "utf8");
  const majors = nodeMatrix(ci).map(nodeMajor);
  assert.ok(majors.includes(floor.core[0]), `the CI matrix must include the floor major ${floor.core[0]}.x`);
  assert.ok(majors.includes(26), "the CI matrix must keep the current major 26.x covered");
  for (const major of majors) {
    assert.ok(major >= floor.core[0], `the CI matrix major ${major}.x is below engines.node ${pkg.engines.node}`);
  }
  const release = await readFile(join(root, ".github/workflows/release.yml"), "utf8");
  const releaseNode = /node-version:\s*['"](\d+\.x)['"]/.exec(release)?.[1];
  assert.ok(releaseNode, "the release workflow must pin a node major");
  const releaseMajor = nodeMajor(releaseNode);
  assert.ok(releaseMajor >= floor.core[0], "the release workflow node major is below engines.node");
  assert.ok(majors.includes(releaseMajor), "the release workflow node major must be covered by the CI matrix");
});
