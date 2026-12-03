import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// STORE-LAUNCH-RULES §0: no product signs anyone in with Amazon Cognito. Sign-in is
// Cumulus ID only. This pins the removal: no Cognito button, provider, setting, SDK
// dependency or env name may come back in code, config or the web app. Markdown docs
// are not scanned, so a doc that records the removal does not trip it.

const root = fileURLToPath(new URL("..", import.meta.url));
const skipDirs = new Set([".git", "node_modules"]);
const self = relative(root, fileURLToPath(import.meta.url));

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!skipDirs.has(name)) yield* walk(path);
    } else {
      yield relative(root, path).split(sep).join("/");
    }
  }
}

// The files the repo would keep: tracked files plus untracked files that are not
// gitignored. Ignored paths (local .env files, the .nt-logs/ scratch run logs) are not
// part of the product, and a log that quotes the word must not turn the suite red.
// Without git, fall back to walking the tree.
function repoFiles(): string[] {
  try {
    const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      cwd: root,
      encoding: "utf8",
    });
    return out.split("\0").filter(Boolean);
  } catch {
    return [...walk(root)];
  }
}

function read(rel: string): string | null {
  try {
    return readFileSync(join(root, rel), "utf8");
  } catch {
    return null; // deleted or binary file
  }
}

test("no Cognito sign-in path remains in code, config or the web app", () => {
  const hits: string[] = [];
  for (const rel of repoFiles()) {
    if (rel.endsWith(".md") || rel === self.split(sep).join("/")) continue;
    const text = read(rel);
    if (text !== null && /cognito/i.test(text)) hits.push(rel);
  }
  assert.deepEqual(hits, [], "remove Cognito sign-in (STORE-LAUNCH-RULES §0); sign-in is Cumulus ID only");
});

// Docs may not offer Cognito either. PROGRESS.md is exempt: it is the build log that
// records the removal, so it names Cognito on purpose.
test("no README or doc page offers Cognito sign-in", () => {
  const hits: string[] = [];
  for (const rel of repoFiles()) {
    if (!rel.endsWith(".md") || rel === "PROGRESS.md") continue;
    const text = read(rel);
    if (text !== null && /cognito/i.test(text)) hits.push(rel);
  }
  assert.deepEqual(hits, [], "docs must not offer Cognito sign-in (STORE-LAUNCH-RULES §0)");
});

test("the sign-in card offers only the Cumulus ID sign-in and create actions", () => {
  const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  const actions = [...html.matchAll(/data-action="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(actions.sort(), ["create", "signin"], "no Cognito or other provider button in the shell");
});
