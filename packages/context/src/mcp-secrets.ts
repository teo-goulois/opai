// The secrets of the MCP servers: the ${NAME} their mcp.json holds. They live
// in the instance's Infisical project (.infisical.yaml), folder /mcp, in its
// default environment, next to the sign-ins of mcp-oauth.ts. At launch, opai
// claude and opai codex read from there the ones the session's servers name
// and the environment lacks, and nothing else of the project.

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { stringify as stringifyYaml } from "yaml";

import { McpError } from "./mcp-servers.ts";

export const SECRETS_FOLDER = "/mcp";
const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;

/** The variables a server's values name, or those of any value. */
export function variables(value: unknown): string[] {
  const names = [...(JSON.stringify(value) ?? "").matchAll(VARIABLE)].map((match) => match[1]!);
  // HOME locates files; it is never a secret.
  return [...new Set(names)].filter((name) => name !== "HOME");
}

/** The Infisical environment of the instance's project, or undefined without one. */
export function infisicalEnv(root: string): string | undefined {
  const file = join(root, ".infisical.yaml");
  if (!existsSync(file)) return undefined;
  const match = /^\s*default-environment:\s*["']?([\w-]+)/m.exec(readFileSync(file, "utf8"));
  return match?.[1] ?? "dev";
}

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

function run(root: string, args: string[]) {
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

/** The CLI profile the instance signs in with, and what the login page asks for. */
type Profile = { name: string; organization?: string; email?: string };

/**
 * The profile the CLI uses in `root`: the profile of the closest directory
 * scope, else the active one. Read from the CLI's config, because a signed
 * out `login status` names none.
 */
function profileFor(root: string): Profile | undefined {
  type Config = {
    activeProfile?: string;
    profiles?: { name: string; organizationName?: string; email?: string }[];
    directoryProfiles?: Record<string, string>;
  };
  let config: Config;
  try {
    const file = join(homedir(), ".infisical", "infisical-config.json");
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const scope = Object.keys(config.directoryProfiles ?? {})
    .filter((dir) => root === dir || root.startsWith(`${dir}/`))
    .sort((a, b) => b.length - a.length)[0];
  const name = scope ? config.directoryProfiles![scope]! : config.activeProfile;
  if (!name) return undefined;
  const profile = config.profiles?.find((entry) => entry.name === name);
  return { name, organization: profile?.organizationName, email: profile?.email };
}

/** How to sign the profile back in, the organization to pick on the page included. */
function signInHint(profile: Profile | undefined): string {
  if (!profile) return "see `infisical profile list`, then `infisical login --profile <name>`";
  const who = [profile.organization && `organization ${profile.organization}`, profile.email]
    .filter(Boolean)
    .join(", ");
  const pick = profile.organization ? `, then pick ${profile.organization} on the page` : "";
  return `profile ${profile.name}${who ? ` (${who})` : ""}: run \`infisical login --profile ${profile.name}\`${pick}`;
}

// When each instance was last seen signed in, so a launch checks once.
const signedInAt = new Map<string, number>();
const SIGNED_IN_FOR = 60_000;
// A signed-out profile is told once an hour, not at every helper.
const TOLD_EVERY = 60 * 60_000;

/**
 * Throws, naming the profile to sign in, unless the CLI holds a live session.
 * Without one, any other command starts `infisical login`, which opens a
 * browser page: every session launched would open one more. `login status`
 * only reports, and exits 0 even signed out, so its JSON is what counts.
 */
function ensureSignedIn(root: string) {
  const at = signedInAt.get(root);
  if (at !== undefined && Date.now() - at < SIGNED_IN_FOR) return;
  const profile = profileFor(root);
  let problem: string;
  try {
    const output = run(root, ["login", "status", "--json", "--silent"]);
    const { sessions = [] } = JSON.parse(output.slice(output.indexOf("{"))) as {
      sessions?: { principalType?: string; status?: string; token?: { exp?: number } }[];
    };
    const session = sessions.find((entry) => entry.principalType === "user") ?? sessions[0];
    const exp = session?.token?.exp;
    if (session?.status === "authenticated" && (!exp || exp * 1000 > Date.now())) {
      signedInAt.set(root, Date.now());
      return;
    }
    problem = session ? "session expired" : "signed out";
  } catch (error) {
    const text = `${(error as { stderr?: unknown }).stderr ?? ""} ${(error as Error).message}`;
    // Over SSH the login keychain stays locked: the session is there, unreadable.
    if (/keyring|keychain/i.test(text)) {
      throw new McpError(
        "Infisical: the macOS keychain is locked (an SSH session?), so the CLI cannot read its session. Run this from the Mac's own session, or unlock it with `security unlock-keychain`",
      );
    }
    const line = text.split("\n").find((entry) => /^error:/i.test(entry.trim()));
    const reason =
      error instanceof McpError ? error.message : line?.trim().slice("error:".length).trim();
    problem = `status unknown${reason ? ` (${reason})` : ""}`;
  }
  signedInAt.delete(root);
  const message = `Infisical ${problem}, ${signInHint(profile)}`;
  tellOnce(root, profile?.name ?? "default", message);
  throw new McpError(message);
}

/** A notification, at most once an hour per profile, so a signed-out machine is noticed. */
function tellOnce(root: string, name: string, message: string) {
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

function infisical(root: string, args: string[]) {
  const env = infisicalEnv(root);
  if (!env) throw new McpError("the instance has no Infisical project (.infisical.yaml)");
  ensureSignedIn(root);
  try {
    // From the instance, so a profile bound to it picks the organization.
    return run(root, [...args, `--env=${env}`, "--silent"]);
  } catch (error) {
    if (error instanceof McpError) throw error;
    const lines = String((error as { stderr?: unknown }).stderr ?? "")
      .split("\n")
      .map((line) => line.trim());
    // The API's message when there is one, else the CLI's error, else the
    // last line that says something.
    const reason =
      lines
        .find((line) => line.startsWith("Message:"))
        ?.slice("Message:".length)
        .trim() ??
      lines
        .find((line) => /^error:/i.test(line))
        ?.slice("error:".length)
        .trim() ??
      lines
        .filter(
          (line) =>
            line &&
            !/^(warning|new release|to update|using profile|if this issue continues)/i.test(line),
        )
        .at(-1);
    throw new McpError(`Infisical: ${reason ?? (error as Error).message}`);
  }
}

/** The secrets of a folder (the MCP one by default), by name; only `names` when given. */
export function readSecrets(
  root: string,
  names?: string[],
  folder = SECRETS_FOLDER,
): Record<string, string> {
  const output = infisical(root, ["export", `--path=${folder}`, "--format=json"]);
  const secrets = JSON.parse(output) as { key: string; value: string }[];
  const wanted = names && new Set(names);
  return Object.fromEntries(
    secrets
      .filter((secret) => !wanted || wanted.has(secret.key))
      .map((secret) => [secret.key, secret.value]),
  );
}

/** Writes secrets into the folder, creating it the first time. Values never go in arguments. */
export function storeSecrets(root: string, values: Record<string, string>) {
  if (Object.keys(values).length === 0) return;
  try {
    infisical(root, ["secrets", "folders", "create", "--name=mcp", "--path=/"]);
  } catch (error) {
    if (!/exist/i.test((error as Error).message)) throw error;
  }
  const folder = mkdtempSync(join(tmpdir(), "opai-secrets-"));
  try {
    const file = join(folder, "secrets.yaml");
    writeFileSync(file, stringifyYaml(values), { mode: 0o600 });
    infisical(root, ["secrets", "set", `--path=${SECRETS_FOLDER}`, `--file=${file}`]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Removes a secret from the folder. */
export function deleteSecret(root: string, name: string) {
  infisical(root, ["secrets", "delete", name, `--path=${SECRETS_FOLDER}`, "--type=shared"]);
}
