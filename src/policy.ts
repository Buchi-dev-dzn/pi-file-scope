/**
 * pi-file-scope policy core.
 *
 * Pure Node.js module (no Pi imports) so it can be unit-tested directly.
 *
 * Model:
 * - The policy is either OFF (no effect at all) or ON.
 * - ON starts with zero grants. A grant is an exact file or a folder inside the
 *   project root, with mode "ro" (read) or "rw" (read + write/edit).
 * - Only Pi's built-in `read`, `write`, and `edit` tools can be allowed. Every
 *   other tool call (bash, ls, grep, find, MCP, codemode, extension tools,
 *   overridden built-ins, unknown names) is blocked while ON.
 * - Targets are checked by canonical path (symlinks resolved, case resolved
 *   via realpath(3)), and the tool input path is rewritten to that canonical
 *   absolute path so the tool opens exactly what was checked.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type Mode = "ro" | "rw";
export type Op = "read" | "write";

export interface Grant {
	/** Canonical absolute path. */
	path: string;
	/** "dir" grants cover descendants (with exclusions); "file" grants are exact. */
	kind: "file" | "dir";
	mode: Mode;
	/** True when the file did not exist when the grant was made (rw only). */
	missingAtGrant?: boolean;
}

/** Folder grants never extend into these names; they need their own explicit grant. */
export const PROTECTED_NAMES: readonly string[] = [".git", ".hg", ".svn", ".jj", ".pi", ".agents"];

/** Dependency / cache folders: hidden from the picker and not inherited by folder grants. */
export const DEPENDENCY_CACHE_NAMES: readonly string[] = [
	"node_modules",
	"bower_components",
	"jspm_packages",
	".pnpm-store",
	".yarn",
	".venv",
	"venv",
	"__pycache__",
	".mypy_cache",
	".pytest_cache",
	".ruff_cache",
	".tox",
	".nox",
	".cache",
	".parcel-cache",
	".next",
	".nuxt",
	".svelte-kit",
	".turbo",
	".gradle",
	".terraform",
];

const NON_INHERITED_LOWER = new Set([...PROTECTED_NAMES, ...DEPENDENCY_CACHE_NAMES].map((n) => n.toLowerCase()));

/** Returns a reason if a path segment may not be reached through a folder grant. Case-insensitive. */
export function nonInheritableSegment(name: string): string | undefined {
	const lower = name.toLowerCase();
	if (NON_INHERITED_LOWER.has(lower)) return name;
	if (lower === ".env" || lower.startsWith(".env.")) return name;
	return undefined;
}

/** Characters Pi's tool path normalization rewrites to ASCII space (utils/paths.js UNICODE_SPACES). */
const PI_NORMALIZED_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/;
const MAX_PATH_LENGTH = 4096;

export type Result<T> = { ok: true; value: T } | { ok: false; reason: string };
const fail = <T>(reason: string): Result<T> => ({ ok: false, reason });

/** True when child === parent or child is below parent, compared by whole path components. */
export function isWithin(parent: string, child: string): boolean {
	if (child === parent) return true;
	const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
	return child.startsWith(prefix);
}

function errCode(error: unknown): string {
	return (error as NodeJS.ErrnoException | undefined)?.code ?? "UNKNOWN";
}

/**
 * Validate the raw path string and mirror the parts of Pi's own normalization
 * that are unambiguous (one leading "@" is stripped, as Pi does). Forms whose
 * meaning depends on normalization (~, file:, Unicode spaces) are rejected.
 */
export function normalizeRawPath(raw: unknown): Result<string> {
	if (typeof raw !== "string") return fail("path is missing or not a string");
	if (raw.length === 0) return fail("path is empty");
	if (raw.length > MAX_PATH_LENGTH) return fail("path is too long");
	if (raw.includes("\0")) return fail("path contains a NUL byte");
	if (PI_NORMALIZED_SPACES.test(raw)) return fail("path contains Unicode space characters that Pi would rewrite; ambiguous");
	let value = raw;
	if (value.startsWith("@")) value = value.slice(1);
	if (value.length === 0) return fail("path is empty");
	if (value.startsWith("~")) return fail("home-relative (~) paths are not supported; use a project-relative path");
	if (/^file:/i.test(value)) return fail("file: URLs are not supported; use a project-relative path");
	if (process.platform === "win32") return fail("file-scope does not support Windows paths");
	return { ok: true, value };
}

export interface ResolvedTarget {
	/** Canonical absolute path (no symlinks, on-disk case for existing components). */
	canonical: string;
	exists: boolean;
	isDirectory: boolean;
	nlink: number;
}

/**
 * Resolve a path against the project.
 *
 * - The lexical absolute path must be inside the project root (either its
 *   lexical cwd form or its canonical form): no `..` escapes, no absolute
 *   paths elsewhere, even if a symlink there points back inside.
 * - Existing targets are canonicalized with realpath(3); the canonical path
 *   must also be inside the canonical root.
 * - Missing targets (only when allowMissing): the nearest existing ancestor
 *   must be a real directory; dangling symlinks anywhere are rejected.
 */
export function resolveTarget(
	raw: unknown,
	roots: { lexicalRoot: string; canonicalRoot: string },
	allowMissing: boolean,
): Result<ResolvedTarget> {
	const normalized = normalizeRawPath(raw);
	if (!normalized.ok) return normalized;
	const lexical = path.resolve(roots.lexicalRoot, normalized.value);
	if (!isWithin(roots.lexicalRoot, lexical) && !isWithin(roots.canonicalRoot, lexical)) {
		return fail("path is outside the project root");
	}

	let canonical: string;
	try {
		canonical = fs.realpathSync.native(lexical);
	} catch (error) {
		const code = errCode(error);
		if (code !== "ENOENT") return fail(`cannot resolve path (${code})`);
		if (!allowMissing) return fail("path does not exist");
		const missing = resolveMissing(lexical);
		if (!missing.ok) return missing;
		canonical = missing.value;
		if (!isWithin(roots.canonicalRoot, canonical)) return fail("path resolves outside the project root");
		return { ok: true, value: { canonical, exists: false, isDirectory: false, nlink: 0 } };
	}

	if (!isWithin(roots.canonicalRoot, canonical)) return fail("path resolves outside the project root (symlink)");
	if (PI_NORMALIZED_SPACES.test(canonical)) return fail("resolved path contains Unicode space characters; ambiguous");
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(canonical);
	} catch (error) {
		return fail(`cannot stat path (${errCode(error)})`);
	}
	if (!stat.isFile() && !stat.isDirectory()) return fail("path is not a regular file or folder");
	return { ok: true, value: { canonical, exists: true, isDirectory: stat.isDirectory(), nlink: stat.nlink } };
}

function resolveMissing(lexical: string): Result<string> {
	const tail: string[] = [];
	let current = lexical;
	for (;;) {
		try {
			fs.lstatSync(current);
			break; // exists (possibly as a symlink)
		} catch (error) {
			const code = errCode(error);
			if (code !== "ENOENT") return fail(`cannot inspect path (${code})`);
		}
		const parent = path.dirname(current);
		if (parent === current) return fail("no existing ancestor");
		tail.unshift(path.basename(current));
		current = parent;
	}
	if (tail.length === 0) return fail("path is a dangling symlink");
	let ancestor: string;
	try {
		ancestor = fs.realpathSync.native(current);
	} catch (error) {
		return fail(`parent path is a dangling symlink or unreadable (${errCode(error)})`);
	}
	let stat: fs.Stats;
	try {
		stat = fs.statSync(ancestor);
	} catch (error) {
		return fail(`cannot stat parent (${errCode(error)})`);
	}
	if (!stat.isDirectory()) return fail("a parent path component is not a folder");
	for (const segment of tail) {
		if (segment === "" || segment === "." || segment === "..") return fail("ambiguous path segment");
	}
	const canonical = path.join(ancestor, ...tail);
	if (PI_NORMALIZED_SPACES.test(canonical)) return fail("resolved path contains Unicode space characters; ambiguous");
	return { ok: true, value: canonical };
}

export type ToolDecision =
	| { allow: true; rewritePath?: string; grant?: Grant }
	| { allow: false; reason: string };

export interface ToolCallInfo {
	toolName: string;
	input: unknown;
	/** Session cwd at the time of the call. */
	cwd: string;
	/** True if the tool currently registered under this name is Pi's own built-in implementation. */
	isBuiltinTool: (name: string) => boolean;
}

const GATED_TOOLS: Record<string, { op: Op; keys: readonly string[] }> = {
	read: { op: "read", keys: ["path", "offset", "limit"] },
	write: { op: "write", keys: ["path", "content"] },
	edit: { op: "write", keys: ["path", "edits"] },
};

const GRANT_HINT = "Ask the user to grant access with /file-scope (user command); do not try other tools or paths to work around it.";

export class FileScopeState {
	enabled = false;
	lexicalRoot = "";
	canonicalRoot = "";
	private grants = new Map<string, Grant>();

	reset(): void {
		this.enabled = false;
		this.lexicalRoot = "";
		this.canonicalRoot = "";
		this.grants.clear();
	}

	/** Turn ON with zero grants, rooted at the session cwd. */
	enable(cwd: string): Result<string> {
		if (process.platform === "win32") return fail("file-scope does not support Windows");
		const lexicalRoot = path.resolve(cwd);
		let canonicalRoot: string;
		try {
			canonicalRoot = fs.realpathSync.native(lexicalRoot);
		} catch (error) {
			return fail(`cannot resolve project root (${errCode(error)})`);
		}
		if (canonicalRoot === path.parse(canonicalRoot).root) return fail("refusing to use the filesystem root as project root");
		this.grants.clear();
		this.lexicalRoot = lexicalRoot;
		this.canonicalRoot = canonicalRoot;
		this.enabled = true;
		return { ok: true, value: canonicalRoot };
	}

	disable(): void {
		this.reset();
	}

	listGrants(): Grant[] {
		return [...this.grants.values()].sort((a, b) => a.path.localeCompare(b.path));
	}

	counts(): { ro: number; rw: number } {
		let ro = 0;
		let rw = 0;
		for (const grant of this.grants.values()) {
			if (grant.mode === "ro") ro++;
			else rw++;
		}
		return { ro, rw };
	}

	/** Project-relative display form of a canonical path. */
	display(canonical: string, kind?: "file" | "dir"): string {
		const rel = path.relative(this.canonicalRoot, canonical) || ".";
		return kind === "dir" && rel !== "." ? `${rel}/` : rel;
	}

	private roots() {
		return { lexicalRoot: this.lexicalRoot, canonicalRoot: this.canonicalRoot };
	}

	/**
	 * Add or change a grant from a user-supplied path. The path must already be
	 * in canonical form relative to the project (no symlinked components), so a
	 * grant never silently names a different location than the one typed.
	 */
	grant(rawPath: string, mode: Mode): Result<Grant> {
		if (!this.enabled) return fail("file-scope is OFF; run /file-scope on first");
		const resolved = resolveTarget(rawPath, this.roots(), mode === "rw");
		if (!resolved.ok) return resolved;
		const target = resolved.value;
		const normalized = normalizeRawPath(rawPath);
		if (!normalized.ok) return normalized;
		const lexical = path.resolve(this.lexicalRoot, normalized.value);
		const base = isWithin(this.canonicalRoot, lexical) ? this.canonicalRoot : this.lexicalRoot;
		const expected = path.join(this.canonicalRoot, path.relative(base, lexical));
		if (expected !== target.canonical) {
			return fail(
				`path goes through a symlink or differs in case from the real path; grant the real path instead: ${this.display(target.canonical)}`,
			);
		}
		if (target.exists && !target.isDirectory && target.nlink > 1 && mode === "rw") {
			return fail("file has multiple hard links; read/write grants on hard-linked files are refused");
		}
		const grant: Grant = {
			path: target.canonical,
			kind: target.exists && target.isDirectory ? "dir" : "file",
			mode,
			...(target.exists ? {} : { missingAtGrant: true }),
		};
		this.grants.set(grant.path, grant);
		return { ok: true, value: grant };
	}

	/** Remove the grant entry for exactly this path (canonical or as typed). */
	revoke(rawPath: string): Result<Grant> {
		if (!this.enabled) return fail("file-scope is OFF; nothing to revoke");
		const normalized = normalizeRawPath(rawPath);
		if (!normalized.ok) return normalized;
		const lexical = path.resolve(this.lexicalRoot, normalized.value);
		const candidates = [lexical];
		if (isWithin(this.lexicalRoot, lexical)) {
			candidates.push(path.join(this.canonicalRoot, path.relative(this.lexicalRoot, lexical)));
		}
		try {
			candidates.push(fs.realpathSync.native(lexical));
		} catch {
			// missing paths can still be revoked by their stored name
		}
		for (const candidate of candidates) {
			const existing = this.grants.get(candidate);
			if (existing) {
				this.grants.delete(candidate);
				return { ok: true, value: existing };
			}
		}
		return fail("no grant entry for that exact path (folder grants above it still apply; use `/file-scope status`)");
	}

	getGrant(canonical: string): Grant | undefined {
		return this.grants.get(canonical);
	}

	/** Most specific grant covering a canonical target, honoring folder-inheritance exclusions. */
	findCoveringGrant(canonical: string): Grant | undefined {
		let best: Grant | undefined;
		for (const grant of this.grants.values()) {
			if (grant.kind === "file") {
				if (grant.path !== canonical) continue;
			} else {
				if (canonical === grant.path || !isWithin(grant.path, canonical)) continue;
				const segments = path.relative(grant.path, canonical).split(path.sep);
				if (segments.some((segment) => nonInheritableSegment(segment) !== undefined)) continue;
			}
			if (!best || grant.path.length > best.path.length) best = grant;
		}
		return best;
	}

	/** Decide one tool call. OFF => allow without any change. */
	evaluate(call: ToolCallInfo): ToolDecision {
		if (!this.enabled) return { allow: true };
		const spec = Object.hasOwn(GATED_TOOLS, call.toolName) ? GATED_TOOLS[call.toolName] : undefined;
		if (!spec) {
			return {
				allow: false,
				reason: `tool "${call.toolName}" is not allowed while file scope is ON (only built-in read/write/edit on granted paths). ${GRANT_HINT}`,
			};
		}
		if (!call.isBuiltinTool(call.toolName)) {
			return {
				allow: false,
				reason: `tool "${call.toolName}" is not Pi's built-in implementation (overridden by an extension); blocked while file scope is ON.`,
			};
		}
		if (path.resolve(call.cwd) !== this.lexicalRoot) {
			return { allow: false, reason: "session working directory changed since file scope was turned ON; blocked." };
		}
		const input = call.input;
		if (!input || typeof input !== "object" || Array.isArray(input)) {
			return { allow: false, reason: "tool input is not an object; blocked." };
		}
		const unknownKeys = Object.keys(input).filter((key) => !spec.keys.includes(key));
		if (unknownKeys.length > 0) {
			return { allow: false, reason: `unexpected ${call.toolName} argument(s): ${unknownKeys.join(", ")}; blocked.` };
		}
		const rawPath = (input as { path?: unknown }).path;
		const resolved = resolveTarget(rawPath, this.roots(), spec.op === "write" && call.toolName === "write");
		if (!resolved.ok) {
			return { allow: false, reason: `${call.toolName} ${JSON.stringify(rawPath)}: ${resolved.reason}. ${GRANT_HINT}` };
		}
		const target = resolved.value;
		if (target.isDirectory) {
			return { allow: false, reason: `${call.toolName} ${JSON.stringify(rawPath)}: is a folder; blocked.` };
		}
		if (spec.op === "write" && target.exists && target.nlink > 1) {
			return {
				allow: false,
				reason: `${call.toolName} ${JSON.stringify(rawPath)}: file has multiple hard links; writes are refused.`,
			};
		}
		const grant = this.findCoveringGrant(target.canonical);
		const shown = this.display(target.canonical);
		if (!grant) {
			return { allow: false, reason: `${call.toolName} ${shown}: no grant covers this path. ${GRANT_HINT}` };
		}
		if (spec.op === "write" && grant.mode !== "rw") {
			return { allow: false, reason: `${call.toolName} ${shown}: granted read-only. ${GRANT_HINT}` };
		}
		return { allow: true, rewritePath: target.canonical, grant };
	}
}
