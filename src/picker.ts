/**
 * Keyboard picker for /file-scope built on ctx.ui.select / ctx.ui.input, so it
 * works in the TUI (arrow keys, type-to-filter, Enter, Escape) and over RPC.
 *
 * Directories are listed lazily, one level at a time, only when entered.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
	DEPENDENCY_CACHE_NAMES,
	type FileScopeState,
	type Mode,
	PROTECTED_NAMES,
	nonInheritableSegment,
} from "./policy.ts";

export interface PickerUI {
	select(title: string, options: string[]): Promise<string | undefined>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

export interface PickerHooks {
	/** Turn ON (fresh, no grants). Returns an error message on failure. */
	turnOn(): string | undefined;
	turnOff(): void;
	/** Called after any state change so the status line can refresh. */
	changed(): void;
}

/** Folders hidden from the picker listing (they remain grantable by typing a path). */
const HIDDEN_FROM_PICKER = new Set([...DEPENDENCY_CACHE_NAMES, ".git", ".hg", ".svn", ".jj"]);
const MAX_SCAN = 2000;
const MAX_SHOWN = 300;

export const INHERITANCE_NOTE =
	`A folder grant covers every file below it except paths through ${PROTECTED_NAMES.join(", ")}, .env*, ` +
	`and dependency/cache folders (node_modules, .venv, __pycache__, .cache, …); those need their own explicit grant. ` +
	`The most specific grant wins. Symlinks are checked by their real target.`;

export function modeLabel(mode: Mode): string {
	return mode === "rw" ? "read/write" : "read-only";
}

export async function runPicker(state: FileScopeState, ui: PickerUI, hooks: PickerHooks): Promise<void> {
	for (;;) {
		const options = new Map<string, () => Promise<boolean | void>>();
		let title: string;
		if (!state.enabled) {
			title = "File scope is OFF (no effect on tools).";
			options.set("Turn ON (starts with no grants; blocks every AI tool call until you grant paths)", async () => {
				const error = hooks.turnOn();
				if (error) ui.notify(`file-scope: ${error}`, "error");
				hooks.changed();
			});
			options.set("Done", async () => true);
		} else {
			const { ro, rw } = state.counts();
			title = `File scope ON — root ${state.canonicalRoot} — ${ro} read-only, ${rw} read/write`;
			options.set("Browse project files and folders…", async () => {
				await browse(state, ui, hooks, state.canonicalRoot);
			});
			options.set("Type a path…", async () => {
				const typed = await ui.input("Path (relative to the project root; spaces allowed)", "src/file name.ts");
				const trimmed = typed?.trim();
				if (!trimmed) return;
				await chooseMode(state, ui, hooks, trimmed, undefined);
			});
			for (const grant of state.listGrants()) {
				const label = `Edit grant: [${grant.mode}] ${state.display(grant.path, grant.kind)}`;
				options.set(label, async () => {
					await chooseMode(state, ui, hooks, grant.path, grant.kind);
				});
			}
			options.set("Turn OFF (discard all grants)", async () => {
				hooks.turnOff();
				hooks.changed();
				ui.notify("file-scope: OFF. All grants discarded; tools behave normally.", "warning");
			});
			options.set("Done", async () => true);
		}
		const choice = await ui.select(title, [...options.keys()]);
		if (choice === undefined) return;
		const action = options.get(choice);
		if (!action) return;
		if ((await action()) === true) return;
	}
}

interface Listing {
	dirs: string[];
	files: string[];
	links: string[];
	hidden: number;
	truncated: boolean;
}

function listDirectory(dir: string): Listing {
	const listing: Listing = { dirs: [], files: [], links: [], hidden: 0, truncated: false };
	const handle = fs.opendirSync(dir);
	try {
		let scanned = 0;
		for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
			if (++scanned > MAX_SCAN) {
				listing.truncated = true;
				break;
			}
			let isDir = entry.isDirectory();
			let isFile = entry.isFile();
			let isLink = entry.isSymbolicLink();
			if (!isDir && !isFile && !isLink) {
				try {
					const st = fs.lstatSync(path.join(dir, entry.name));
					isDir = st.isDirectory();
					isFile = st.isFile();
					isLink = st.isSymbolicLink();
				} catch {
					continue;
				}
			}
			if (isLink) listing.links.push(entry.name);
			else if (isDir) {
				if (HIDDEN_FROM_PICKER.has(entry.name) || HIDDEN_FROM_PICKER.has(entry.name.toLowerCase())) listing.hidden++;
				else listing.dirs.push(entry.name);
			} else if (isFile) listing.files.push(entry.name);
		}
	} finally {
		handle.closeSync();
	}
	const byName = (a: string, b: string) => a.localeCompare(b);
	listing.dirs.sort(byName);
	listing.files.sort(byName);
	listing.links.sort(byName);
	return listing;
}

async function browse(state: FileScopeState, ui: PickerUI, hooks: PickerHooks, start: string): Promise<void> {
	let dir = start;
	for (;;) {
		if (!state.enabled) return;
		let listing: Listing;
		try {
			listing = listDirectory(dir);
		} catch (error) {
			ui.notify(`file-scope: cannot list ${state.display(dir, "dir")}: ${(error as Error).message}`, "error");
			return;
		}
		const rel = state.display(dir, "dir");
		const options = new Map<string, () => Promise<"up" | "stay" | string | void>>();
		const exact = state.getGrant(dir);
		options.set(`✓ Choose this folder: ${rel}${exact ? `  [${exact.mode}]` : ""}`, async () => {
			await chooseMode(state, ui, hooks, dir, "dir");
			return "stay";
		});
		if (dir !== state.canonicalRoot) options.set("↑ .. (parent folder)", async () => "up");
		let shown = 0;
		const add = (label: string, action: () => Promise<"up" | "stay" | string | void>) => {
			if (shown >= MAX_SHOWN || options.has(label)) return;
			options.set(label, action);
			shown++;
		};
		const tag = (name: string, full: string) => {
			const grant = state.getGrant(full);
			const parts: string[] = [];
			if (grant) parts.push(`[${grant.mode}]`);
			if (nonInheritableSegment(name)) parts.push("(not inherited)");
			return parts.length ? `  ${parts.join(" ")}` : "";
		};
		for (const name of listing.dirs) {
			const full = path.join(dir, name);
			add(`${name}/${tag(name, full)}`, async () => full);
		}
		for (const name of listing.files) {
			const full = path.join(dir, name);
			add(`${name}${tag(name, full)}`, async () => {
				await chooseMode(state, ui, hooks, full, "file");
				return "stay";
			});
		}
		for (const name of listing.links) {
			add(`${name} → symlink (grant its real path instead)`, async () => {
				ui.notify("file-scope: symlinks are not grantable; browse to or type the real target path.", "warning");
				return "stay";
			});
		}
		const total = listing.dirs.length + listing.files.length + listing.links.length;
		const notes: string[] = [];
		if (listing.hidden > 0) notes.push(`${listing.hidden} dependency/cache/VCS folder(s) hidden`);
		if (total > shown || listing.truncated) notes.push("listing truncated; use “Type a path…”");
		const title = `Browse ${rel}${notes.length ? ` (${notes.join("; ")})` : ""}. ${INHERITANCE_NOTE}`;
		const choice = await ui.select(title, [...options.keys()]);
		if (choice === undefined) {
			if (dir === start) return;
			dir = path.dirname(dir);
			continue;
		}
		const result = await options.get(choice)?.();
		if (result === "up") dir = path.dirname(dir);
		else if (typeof result === "string" && result !== "stay") dir = result;
	}
}

async function chooseMode(
	state: FileScopeState,
	ui: PickerUI,
	hooks: PickerHooks,
	target: string,
	kind: "file" | "dir" | undefined,
): Promise<void> {
	const absolute = path.isAbsolute(target) ? target : path.resolve(state.lexicalRoot, target);
	let existing = state.getGrant(absolute);
	if (!existing) {
		try {
			existing = state.getGrant(fs.realpathSync.native(absolute));
		} catch {
			// not existing yet
		}
	}
	const shown = path.isAbsolute(target) ? state.display(target, kind) : target;
	const options = ["Read-only (ro)", "Read/write (rw)"];
	if (existing) options.push("Revoke this grant");
	options.push("Cancel");
	const what = kind === "dir" ? `folder ${shown}` : shown;
	const current = existing ? ` Currently ${modeLabel(existing.mode)}.` : "";
	const note = kind === "dir" ? ` ${INHERITANCE_NOTE}` : "";
	const choice = await ui.select(`Access for ${what}?${current}${note}`, options);
	if (!choice || choice === "Cancel") return;
	if (choice === "Revoke this grant" && existing) {
		const result = state.revoke(existing.path);
		ui.notify(result.ok ? `file-scope: revoked ${state.display(existing.path, existing.kind)}` : `file-scope: ${result.reason}`, result.ok ? "info" : "error");
		hooks.changed();
		return;
	}
	const mode: Mode = choice.startsWith("Read/write") ? "rw" : "ro";
	const result = state.grant(target, mode);
	if (result.ok) {
		ui.notify(`file-scope: ${modeLabel(mode)} → ${state.display(result.value.path, result.value.kind)}`, "info");
	} else {
		ui.notify(`file-scope: ${result.reason}`, "error");
	}
	hooks.changed();
}
