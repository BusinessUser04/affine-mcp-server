#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  validateForkImageRelease,
  validateReleaseGitState,
  validateReleaseMetadata,
  versionFromReleaseTag,
} from "../scripts/verify-release.mjs";

function writeFixture(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "affine-release-test-"));
  const version = overrides.version || "2.5.0";
  const files = {
    "package.json": JSON.stringify({ version: overrides.packageVersion || version }),
    "package-lock.json": JSON.stringify({
      version: overrides.lockVersion || version,
      packages: { "": { version: overrides.lockPackageVersion || version } },
    }),
    "tool-manifest.json": JSON.stringify({ version: overrides.manifestVersion || version, tools: [] }),
    "README.md": `[![Version](https://img.shields.io/badge/version-${overrides.badgeVersion || version}-blue)](#)`,
    "CHANGELOG.md": `## [${overrides.changelogVersion || version}]\n[${overrides.changelogVersion || version}]: https://example.test/releases/tag/v${overrides.changelogTag || overrides.changelogVersion || version}${overrides.changelogExtra || ""}`,
    "RELEASE_NOTES.md": `## Version ${overrides.notesVersion || version}`,
  };

  for (const [name, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, name), contents);
  }
  return root;
}

assert.equal(versionFromReleaseTag("v2.5.0"), "2.5.0");
for (const tag of ["2.5.0", "v2.5", "v2.5.0-beta.1", "v02.5.0", "release-v2.5.0"]) {
  assert.throws(() => versionFromReleaseTag(tag), /exact vX\.Y\.Z format/);
}

const validRoot = writeFixture();
assert.deepEqual(validateReleaseMetadata(validRoot, "v2.5.0"), {
  tag: "v2.5.0",
  version: "2.5.0",
});

const invalidRoot = writeFixture({
  lockVersion: "2.4.0",
  manifestVersion: "2.4.0",
  badgeVersion: "2.4.0",
  notesVersion: "2.4.0",
});
assert.throws(
  () => validateReleaseMetadata(invalidRoot, "v2.5.0"),
  error =>
    error.message.includes("package-lock.json root version") &&
    error.message.includes("tool-manifest.json version") &&
    error.message.includes("README version badge") &&
    error.message.includes("RELEASE_NOTES.md has no release section"),
);

const mismatchedLinkRoot = writeFixture({
  changelogTag: "2.4.0",
  changelogExtra: "\n[other]: https://example.test/releases/tag/v2.5.0",
});
assert.throws(
  () => validateReleaseMetadata(mismatchedLinkRoot, "v2.5.0"),
  /CHANGELOG\.md has no release link for v2\.5\.0/,
);

const prereleaseHeadingRoot = writeFixture({ notesVersion: "2.5.0-beta.1" });
assert.throws(
  () => validateReleaseMetadata(prereleaseHeadingRoot, "v2.5.0"),
  /RELEASE_NOTES\.md has no release section for 2\.5\.0/,
);

const calls = [];
const fakeGit = (args) => {
  calls.push(args.join(" "));
  if (args[0] === "cat-file") return "tag";
  if (args[0] === "rev-parse") return "abc123";
  return "";
};
assert.deepEqual(
  validateReleaseGitState(validRoot, {
    tag: "v2.5.0",
    commit: "abc123",
    mainRef: "origin/main",
  }, fakeGit),
  { commit: "abc123", mainRef: "origin/main", tag: "v2.5.0" },
);
assert.deepEqual(calls, [
  "cat-file -t refs/tags/v2.5.0",
  "rev-parse refs/tags/v2.5.0^{commit}",
  "rev-parse abc123^{commit}",
  "merge-base --is-ancestor abc123 origin/main",
]);

assert.throws(
  () => validateReleaseGitState(validRoot, {
    tag: "v2.5.0",
    commit: "abc123",
    mainRef: "origin/main",
  }, (args) => args[0] === "cat-file" ? "commit" : "abc123"),
  /must be an annotated tag; found Git object type commit/,
);

assert.throws(
  () => validateReleaseGitState(validRoot, {
    tag: "v2.5.0",
    commit: "different",
    mainRef: "origin/main",
  }, (args) => {
    if (args[0] === "cat-file") return "tag";
    return args[1].startsWith("refs/tags/v2.5.0") ? "tagged" : "requested";
  }),
  /not the requested release commit/,
);

// Real isolated Git repository: no external remote, workflow, or publication.
const forkRoot = writeFixture();
const git = (...args) => execFileSync("git", args, { cwd: forkRoot, encoding: "utf8", env: {
  ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
} }).trim();
try {
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "fixture");
  const commit = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", commit);
  const tag = "image-2.5.0-affine0274";
  git("tag", tag);
  const args = {
    tag, commit, mainRef: "origin/main",
    env: {
      GITHUB_EVENT_NAME: "push",
      GITHUB_REPOSITORY_OWNER: "SkyeLord101",
      GITHUB_REPOSITORY: "SkyeLord101/affine-mcp-server",
      GITHUB_REF: `refs/tags/${tag}`,
      GITHUB_REF_NAME: tag,
      GITHUB_SHA: commit,
    },
  };
  assert.equal(validateForkImageRelease(forkRoot, args).imageTag, "2.5.0-affine0274");
  for (const override of [
    { GITHUB_REPOSITORY_OWNER: "other" },
    { GITHUB_REPOSITORY: "SkyeLord101/other" },
    { GITHUB_EVENT_NAME: "workflow_dispatch" },
    { GITHUB_REF: "refs/heads/main" },
    { GITHUB_REF_NAME: "image-2.5.0-wrong" },
    { GITHUB_SHA: "a".repeat(40) },
    { GITHUB_SHA: "HEAD" },
  ]) assert.throws(() => validateForkImageRelease(forkRoot, { ...args, env: { ...args.env, ...override } }));
  for (const invalidTag of ["image-02.5.0-x", "image-2.5.0-", "image-2.5.0-x/y", "image-2.5.0-" + "a".repeat(130), "image-2.4.0-x"]) {
    assert.throws(() => validateForkImageRelease(forkRoot, {
      ...args, tag: invalidTag, env: { ...args.env, GITHUB_REF: `refs/tags/${invalidTag}`, GITHUB_REF_NAME: invalidTag },
    }));
  }
  assert.throws(() => validateForkImageRelease(forkRoot, { ...args, mainRef: "HEAD" }));
  // An annotated tag event is also allowed only if it peels to the exact checkout.
  const annotated = "image-2.5.0-annotated";
  git("tag", "-am", "fixture", annotated);
  assert.equal(validateForkImageRelease(forkRoot, {
    ...args, tag: annotated, env: { ...args.env, GITHUB_REF: `refs/tags/${annotated}`,
      GITHUB_REF_NAME: annotated, GITHUB_SHA: git("rev-parse", `refs/tags/${annotated}`) },
  }).commit, commit);
  // Version metadata must still agree (even without an upstream v tag).
  fs.writeFileSync(path.join(forkRoot, "tool-manifest.json"), '{"version":"2.4.0"}');
  assert.throws(() => validateForkImageRelease(forkRoot, args), /metadata validation failed/);
  git("checkout", "--", "tool-manifest.json");
  git("commit", "--allow-empty", "-qm", "unmerged");
  const newer = git("rev-parse", "HEAD");
  git("tag", "-f", tag);
  assert.throws(() => validateForkImageRelease(forkRoot, args), /same commit/);
  assert.throws(() => validateForkImageRelease(forkRoot, {
    ...args, commit: newer, env: { ...args.env, GITHUB_SHA: newer },
  }), /merge-base/);
} finally {
  fs.rmSync(forkRoot, { recursive: true, force: true });
}

console.log("Release verification tests passed (upstream and fork image)");
