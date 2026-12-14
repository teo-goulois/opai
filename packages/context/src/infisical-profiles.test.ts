import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { checkProfiles } from "./infisical-profiles.ts";

// Three profiles in the CLI's config, and a fake CLI whose `login status`
// answers per profile, as the real one does with --profile. Any other command
// is logged: it would have opened a login page.
const base = mkdtempSync(join(tmpdir(), "opai-profiles-"));
const root = join(base, "root");
const bin = join(base, "bin");
const home = join(base, "home");
mkdirSync(root);
mkdirSync(bin);
mkdirSync(join(home, ".infisical"), { recursive: true });
writeFileSync(
  join(home, ".infisical", "infisical-config.json"),
  JSON.stringify({
    activeProfile: "work",
    profiles: [
      { name: "work", organizationName: "Work", email: "me@example.com" },
      { name: "client", organizationName: "Client", email: "me@example.com" },
      { name: "old", organizationName: "Old", email: "me@example.com" },
    ],
  }),
);

function fakeCli(status: string) {
  writeFileSync(
    join(bin, "infisical"),
    `#!/bin/sh
if [ "$1 $2" != "login status" ]; then echo "$@" >> "${base}/calls"; exit 0; fi
for arg in "$@"; do profile=$arg; done
${status}
`,
  );
  chmodSync(join(bin, "infisical"), 0o755);
}

const saved = { path: process.env.PATH, home: process.env.HOME };
process.env.PATH = `${bin}:${saved.path}`;
process.env.HOME = home;
after(() => {
  process.env.PATH = saved.path;
  process.env.HOME = saved.home;
  rmSync(base, { recursive: true, force: true });
});

test("every profile is checked, and each one to sign in again is told, with its organization", () => {
  fakeCli(`case "$profile" in
  work) echo '{"sessions": [{"principalType": "user", "status": "authenticated", "token": {"exp": 4000000000}}]}' ;;
  client) echo '{"sessions": [{"principalType": "user", "status": "expired"}]}'; exit 1 ;;
  *) echo '{"sessions": []}' ;;
esac`);
  assert.deepEqual(checkProfiles(root), [
    "work: signed in",
    "client: Infisical session expired, profile client (organization Client, me@example.com): run `infisical login --profile client`, then pick Client on the page",
    "old: Infisical signed out, profile old (organization Old, me@example.com): run `infisical login --profile old`, then pick Old on the page",
  ]);
  assert.ok(!existsSync(join(base, "calls")));
  if (process.platform === "darwin") {
    assert.ok(!existsSync(join(root, ".local", "infisical-told-work")));
    assert.ok(existsSync(join(root, ".local", "infisical-told-client")));
    assert.ok(existsSync(join(root, ".local", "infisical-told-old")));
  }
});

test("a locked keychain is said, not taken for signed-out profiles", () => {
  fakeCli(
    "echo 'error: failed to fetch credentials from keyring because [err=exit status 36]' >&2; exit 1",
  );
  const locked = join(base, "locked");
  mkdirSync(locked);
  const lines = checkProfiles(locked);
  assert.equal(lines.length, 3);
  for (const line of lines) assert.match(line, /keychain is locked/);
  assert.ok(!existsSync(join(locked, ".local")));
});
