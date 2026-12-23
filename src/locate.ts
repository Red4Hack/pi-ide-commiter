/**
 * pi executable discovery.
 *
 * VS Code launched from a GUI launcher (system menu, dock) does not inherit the
 * shell PATH — anyone who installed pi via bun/nvm/npm-global ends up with a
 * `pi` that works in the terminal but not in the extension. So trusting the
 * inherited PATH is not enough: we ask the user's login shell and, as a last
 * resort, scan the known install directories.
 */

import { execFile } from "node:child_process";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const isWindows = platform() === "win32";

/** PATH as the login shell sees it; set only when the inherited one was not enough. */
let loginPath: string | undefined;

/**
 * Environment for running pi. pi is a `#!/usr/bin/env node` script, so finding it
 * is not enough: node has to be on the PATH as well.
 */
export function piEnv(): NodeJS.ProcessEnv {
	return { ...process.env, NO_COLOR: "1", ...(loginPath ? { PATH: loginPath } : {}) };
}

/** Directories used by the package managers that typically install pi. */
function knownInstallPaths(): string[] {
	const home = homedir();
	const names = isWindows ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
	const dirs = isWindows
		? [
				join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "npm"),
				join(home, ".bun", "bin"),
				join(home, ".local", "bin"),
			]
		: [
				join(home, ".bun", "bin"),
				join(home, ".local", "bin"),
				join(home, ".local", "share", "pnpm"),
				join(home, ".npm-global", "bin"),
				join(home, ".volta", "bin"),
				join(home, ".deno", "bin"),
				"/usr/local/bin",
				"/opt/homebrew/bin",
				"/usr/bin",
			];

	const out: string[] = [];
	for (const dir of dirs) for (const name of names) out.push(join(dir, name));
	return out;
}

/** Confirms the candidate really is pi, and not some other file with that name. */
async function verify(candidate: string): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync(candidate, ["--version"], {
			timeout: 10_000,
			encoding: "utf8",
			env: piEnv(),
		});
		if (/\d+\.\d+/.test(stdout)) return candidate;
	} catch {
		/* not executable, does not exist, or is not pi */
	}
	return undefined;
}

/** Asks the user's login shell where pi lives, and adopts its PATH for piEnv(). */
async function askLoginShell(): Promise<string[]> {
	if (isWindows) {
		try {
			const { stdout } = await execFileAsync("where", ["pi"], {
				timeout: 10_000,
				encoding: "utf8",
			});
			return stdout
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter(Boolean);
		} catch {
			return [];
		}
	}

	const shell = process.env.SHELL || "/bin/sh";
	const found: string[] = [];
	const paths: string[] = [];
	// -lic picks up PATH set in interactive rc files (.zshrc, where bun/nvm write);
	// -lc picks up login profiles (.profile, .zprofile).
	for (const flags of ["-lic", "-lc"]) {
		try {
			const { stdout } = await execFileAsync(shell, [flags, 'command -v pi; echo "PATH=$PATH"'], {
				timeout: 10_000,
				encoding: "utf8",
				env: { ...process.env, NO_COLOR: "1" },
			});
			for (const line of stdout.split("\n")) {
				const path = line.trim();
				if (path.startsWith("PATH=/")) paths.push(path.slice(5));
				// A noisy rc file may print other things; only absolute paths matter.
				if (path.startsWith("/") && !found.includes(path)) found.push(path);
			}
		} catch {
			/* shell did not cooperate; try the next strategy */
		}
	}
	if (paths.length) loginPath = [...paths, process.env.PATH ?? ""].filter(Boolean).join(":");
	return found;
}

export class PiNotFoundError extends Error {
	constructor(tried: string[]) {
		super(
			`pi executable not found. Searched the inherited PATH, the login shell and the known install directories${
				tried.length ? ` (${tried.length} candidates tested)` : ""
			}. Install pi, or set an absolute path in pi-ide-commiter.piPath (the output of "which pi").`,
		);
	}
}

let cached: { configured: string; path: string } | undefined;

export function clearPiPathCache(): void {
	cached = undefined;
	loginPath = undefined;
}

/**
 * Resolves the pi path. An empty `configured` (the default) triggers the
 * automatic search; an explicit path is used as given — if it is wrong, the
 * error must point at the setting rather than at the search.
 */
export async function resolvePiPath(
	configured: string,
	log: (line: string) => void,
): Promise<string> {
	const explicit = configured.trim();
	if (cached?.configured === explicit) return cached.path;
	const remember = (path: string): string => {
		cached = { configured: explicit, path };
		return path;
	};

	if (explicit) {
		if (await verify(explicit)) return remember(explicit);
		// The path may be right and only node missing from the inherited PATH.
		await askLoginShell();
		if (await verify(explicit)) return remember(explicit);
		throw new Error(
			`pi-ide-commiter.piPath points at "${explicit}", which did not answer "pi --version". Fix it, or leave it empty for automatic detection.`,
		);
	}

	const tried: string[] = [];

	// 1. Inherited PATH — works when VS Code was launched from a terminal.
	tried.push("pi");
	const onPath = await verify(isWindows ? "pi.cmd" : "pi");
	if (onPath) {
		log("[locate] found pi on the inherited PATH");
		return remember(onPath);
	}

	// 2. Login shell — covers the GUI launcher case.
	for (const candidate of await askLoginShell()) {
		tried.push(candidate);
		const ok = await verify(candidate);
		if (ok) {
			log(`[locate] found pi via login shell: ${ok}`);
			return remember(ok);
		}
	}

	// 3. Known install directories.
	for (const candidate of knownInstallPaths()) {
		tried.push(candidate);
		const ok = await verify(candidate);
		if (ok) {
			log(`[locate] found pi in a known location: ${ok}`);
			return remember(ok);
		}
	}

	log(`[locate] pi not found; ${tried.length} candidates tested`);
	throw new PiNotFoundError(tried);
}
