// The Infisical CLI's login profiles: which one a folder uses, whether it
// holds a live session, and how to sign it back in. Without a session, any
// CLI command but `login status` starts `infisical login`, which opens a
// browser page: every helper, sync or dev server would open one more. So Opai
// asks `login status` first, and says which profile to sign in, with the
// organization to pick on the page.
//
//   node infisical-profiles.ts check   (opai sync: a notification per profile to sign in again)

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { McpError } from "./mcp-servers.ts";
import { ROOT } from "./spaces.ts";

// A CLI that waits forever, as a login waits for its browser page, must not
// outlive its caller. A timeout on execFileSync kills only the CLI, and
// nothing at all when this process dies first, as a headers helper does once
// its app stops waiting. On 2026-11-30 more than 100 of them piled up on
// runner-mac-01. So the CLI runs in its own process group, and a watcher that
// does not depend on this process kills the whole group when time is up.
const RUN_IN_OWN_GROUP = `set -m
"$@" & child=$!
( sleep "$OPAI_INFISICAL_TIMEOUT"; kill -TERM -"$child" ) >/dev/null 2>&1 &
watcher=$!
wait "$child"; status=$?
kill "$watcher" 2>/dev/null
exit "$status"`;
const TERMINATED = 128 + 15;

/** Runs the CLI from `root`, killed with whatever it started after 20 seconds. */
export function runInfisical(root: string, args: string[]) {
  // The variable only lets the tests wait less than the usual 20 seconds.
  const seconds = Number(process.env.OPAI_INFISICAL_TIMEOUT) || 20;
  try {
    return execFileSync("/bin/sh", ["-c", RUN_IN_OWN_GROUP, "sh", "infisical", ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, OPAI_INFISICAL_TIMEOUT: String(seconds) },
      timeout: (seconds + 5) * 1000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if ((error as { status?: unknown }).status === TERMINATED) {
      throw new McpError(`Infisical: no answer within ${seconds} s from infisical ${args[0]}`);
    }
    throw error;
  }
}

/** A CLI profile, and what its login page asks for. */
export type Profile = { name: string; organization?: string; email?: string };

type Config = {
  activeProfile?: string;
  profiles?: { name: string; organizationName?: string; email?: string }[];
  directoryProfiles?: Record<string, string>;
};

// Read from the CLI's config, because a signed-out `login status` names no profile.
function readConfig(): Config | undefined {
  try {
    return JSON.parse(readFileSync(join(homedir(), ".infisical", "infisical-config.json"), "utf8"));
  } catch {
    return undefined;
  }
}

function toProfile(config: Config, name: string): Profile {
  const profile = config.profiles?.find((entry) => entry.name === name);
  return { name, organization: profile?.organizationName, email: profile?.email };
}

/** Every profile of the CLI. */
export function allProfiles(): Profile[] {
  const config = readConfig();
  return (config?.profiles ?? []).map((profile) => toProfile(config!, profile.name));
}

/** The profile the CLI uses in `root`: the one of the closest directory scope, else the active one. */
export function profileFor(root: string): Profile | undefined {
  const config = readConfig();
  if (!config) return undefined;
  const scope = Object.keys(config.directoryProfiles ?? {})
    .filter((dir) => root === dir || root.startsWith(`${dir}/`))
    .sort((a, b) => b.length - a.length)[0];
  const name = scope ? config.directoryProfiles![scope]! : config.activeProfile;
  return name ? toProfile(config, name) : undefined;
}

/** How to sign the profile back in, the organization to pick on the page included. */
export function signInHint(profile: Profile | undefined): string {
  if (!profile) return "see `infisical profile list`, then `infisical login --profile <name>`";
  const who = [profile.organization && `organization ${profile.organization}`, profile.email]
    .filter(Boolean)
    .join(", ");
  const pick = profile.organization ? `, then pick ${profile.organization} on the page` : "";
  return `profile ${profile.name}${who ? ` (${who})` : ""}: run \`infisical login --profile ${profile.name}\`${pick}`;
}

/** Thrown when the login keychain is locked, as over SSH: the session is there, unreadable. */
export class KeychainLocked extends McpError {
  constructor() {
    super(
      "Infisical: the macOS keychain is locked (an SSH session?), so the CLI cannot read its session. Run this from the Mac's own session, or unlock it with `security unlock-keychain`",
    );
  }
}

/**
 * What keeps the profile (the one `root` uses without `name`) from working,
 * or undefined when it holds a live session. `login status` exits 0 signed
 * out and 1 expired, so its JSON is what counts.
 */
export function sessionProblem(root: string, name?: string): string | undefined {
  const profile = name ? ["--profile", name] : [];
  let output: string;
  try {
    output = runInfisical(root, ["login", "status", "--json", "--silent", ...profile]);
  } catch (error) {
    // An expired session exits 1, its JSON on stdout all the same.
    output = String((error as { stdout?: unknown }).stdout ?? "");
    if (!output.includes("{")) {
      const text = `${(error as { stderr?: unknown }).stderr ?? ""} ${(error as Error).message}`;
      if (/keyring|keychain/i.test(text)) throw new KeychainLocked();
      const line = text.split("\n").find((entry) => /^error:/i.test(entry.trim()));
      const reason =
        error instanceof McpError ? error.message : line?.trim().slice("error:".length).trim();
      return `status unknown${reason ? ` (${reason})` : ""}`;
    }
  }
  const { sessions = [] } = JSON.parse(output.slice(output.indexOf("{"))) as {
    sessions?: { principalType?: string; status?: string; token?: { exp?: number } }[];
  };
  const session = sessions.find((entry) => entry.principalType === "user") ?? sessions[0];
  if (!session) return "signed out";
  const exp = session.token?.exp;
  if (session.status === "authenticated" && (!exp || exp * 1000 > Date.now())) return undefined;
  return session.status === "authenticated" || session.status === "expired"
    ? "session expired"
    : `session ${session.status ?? "unknown"}`;
}

// A profile to sign in again is told once an hour, not at every helper or sync.
const TOLD_EVERY = 60 * 60_000;

/** A notification, at most once an hour per profile, so a signed-out machine is noticed. */
export function tellOnce(root: string, name: string, message: string) {
  if (process.platform !== "darwin") return;
  const stamp = join(root, ".local", `infisical-told-${name}`);
  try {
    if (Date.now() - statSync(stamp).mtimeMs < TOLD_EVERY) return;
  } catch {}
  try {
    mkdirSync(dirname(stamp), { recursive: true });
    writeFileSync(stamp, "");
    // Tests leave the stamp and never show a notification.
    if (process.env.NODE_TEST_CONTEXT) return;
    execFileSync("osascript", [
      "-e",
      `display notification ${JSON.stringify(message)} with title "Opai: sign in to Infisical"`,
    ]);
  } catch {}
}

/**
 * Checks every profile, the ones dev servers use through `infisical run` too,
 * and tells each one to sign in again. Returns what it found, one line each.
 */
export function checkProfiles(root: string): string[] {
  return allProfiles().map((profile) => {
    let problem: string | undefined;
    try {
      problem = sessionProblem(root, profile.name);
    } catch (error) {
      if (error instanceof KeychainLocked) return `${profile.name}: ${error.message}`;
      throw error;
    }
    if (!problem) return `${profile.name}: signed in`;
    const message = `Infisical ${problem}, ${signInHint(profile)}`;
    tellOnce(root, profile.name, message);
    return `${profile.name}: ${message}`;
  });
}

if (import.meta.main) {
  const [command] = process.argv.slice(2);
  if (command === "check") {
    for (const line of checkProfiles(ROOT)) console.log(line);
  } else {
    console.error("usage: node infisical-profiles.ts check");
    process.exitCode = 1;
  }
}
