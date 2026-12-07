/**
 * pi-file-scope — opt-in, session-local file access scope for Pi's AI tool calls.
 *
 * OFF (default on every startup, /reload, /new, /resume, /fork): no effect.
 * ON: only Pi's built-in read/write/edit tools on user-granted paths are allowed;
 *     every other AI tool call is blocked. Grants are in memory only.
 *
 * User commands: /file-scope [on|off|status|pick|ro <path>|rw <path>|revoke <path>|help]
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FileScopeState, type Mode } from "./src/policy.ts";
import { INHERITANCE_NOTE, modeLabel, runPicker } from "./src/picker.ts";

/** Leading space sorts the badge before letter-keyed statuses (same trick as bash-guard). */
export const STATUS_KEY = " file-scope";
const NBSP = "\u00A0";
const SUBCOMMANDS = ["on", "off", "status", "pick", "ro", "rw", "revoke", "help"] as const;

const HELP = [
	"/file-scope              open the picker (TUI/RPC)",
	"/file-scope on           turn ON with no grants (blocks every AI tool call until you grant paths)",
	"/file-scope off          turn OFF and discard all grants",
	"/file-scope ro <path>    grant read-only access to a file or folder",
	"/file-scope rw <path>    grant read/write access (write may name a new file)",
	"/file-scope revoke <path> remove the grant entry for exactly that path",
	"/file-scope status       list grants",
	"Paths are relative to the project root; spaces are fine, optional quotes are stripped.",
	INHERITANCE_NOTE,
].join("\n");

export function parseCommandArgs(args: string): { sub: string; rest: string } {
	const trimmed = (args ?? "").trim();
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (!match) return { sub: "", rest: "" };
	let rest = (match[2] ?? "").trim();
	if (rest.length >= 2 && (rest[0] === '"' || rest[0] === "'") && rest.at(-1) === rest[0]) rest = rest.slice(1, -1);
	return { sub: match[1].toLowerCase(), rest };
}

export default function fileScope(pi: ExtensionAPI) {
	const state = new FileScopeState();

	const isBuiltinTool = (name: string): boolean => {
		const info = pi.getAllTools().find((tool) => tool.name === name);
		const source = info?.sourceInfo;
		return source?.source === "builtin" && source.path === `builtin:${name}`;
	};

	const statusText = (ctx: ExtensionContext): string => {
		const { ro, rw } = state.counts();
		const plain = state.enabled ? `FS${NBSP}ON${NBSP}ro:${ro}${NBSP}rw:${rw}` : `FS${NBSP}OFF`;
		try {
			const theme = ctx.ui.theme;
			if (!state.enabled) return theme.fg("dim", plain);
			return theme.bold(theme.fg("warning", `FS${NBSP}ON`)) + theme.fg("muted", `${NBSP}ro:${ro}${NBSP}rw:${rw}`);
		} catch {
			return plain;
		}
	};

	const refresh = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus(STATUS_KEY, statusText(ctx));
	};

	const notify = (ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info") => {
		if (ctx.hasUI) ctx.ui.notify(message, type);
	};

	const describe = (): string => {
		if (!state.enabled) return "file-scope OFF — no effect on tool calls.";
		const lines = [`file-scope ON — root ${state.canonicalRoot}`];
		const grants = state.listGrants();
		if (grants.length === 0) lines.push("  (no grants: every AI tool call is blocked)");
		for (const grant of grants) {
			const extra = grant.missingAtGrant ? " (did not exist when granted)" : "";
			lines.push(`  [${grant.mode}] ${state.display(grant.path, grant.kind)}${extra}`);
		}
		lines.push("Allowed: built-in read on ro/rw grants; built-in write/edit on rw grants. Everything else is blocked.");
		return lines.join("\n");
	};

	const turnOn = (ctx: ExtensionContext): string | undefined => {
		const result = state.enable(ctx.cwd);
		return result.ok ? undefined : result.reason;
	};

	pi.on("session_start", (_event, ctx) => {
		// Fresh runtime for startup, reload, new, resume, fork: always OFF, no grants.
		state.reset();
		refresh(ctx);
	});

	pi.on("session_shutdown", () => {
		state.reset();
	});

	pi.on("tool_call", (event, ctx) => {
		if (!state.enabled) return undefined;
		try {
			const decision = state.evaluate({
				toolName: event.toolName,
				input: event.input,
				cwd: ctx.cwd,
				isBuiltinTool,
			});
			if (!decision.allow) return { block: true, reason: `file-scope: ${decision.reason}` };
			if (decision.rewritePath) (event.input as { path: string }).path = decision.rewritePath;
			return undefined;
		} catch (error) {
			return { block: true, reason: `file-scope: internal error, blocked (fail closed): ${(error as Error).message}` };
		}
	});

	const grantFromCommand = (ctx: ExtensionContext, mode: Mode, rawPath: string) => {
		if (!rawPath) return notify(ctx, `Usage: /file-scope ${mode} <path>`, "error");
		const result = state.grant(rawPath, mode);
		if (!result.ok) return notify(ctx, `file-scope: ${result.reason}`, "error");
		const grant = result.value;
		const inherit = grant.kind === "dir" ? ` ${INHERITANCE_NOTE}` : "";
		notify(ctx, `file-scope: ${modeLabel(mode)} → ${state.display(grant.path, grant.kind)}.${inherit}`, "info");
	};

	pi.registerCommand("file-scope", {
		description: "Session-local file access scope for AI tool calls (on|off|status|pick|ro|rw|revoke)",
		getArgumentCompletions: (prefix: string) => {
			if (prefix.includes(" ")) return null;
			const items = SUBCOMMANDS.filter((name) => name.startsWith(prefix.toLowerCase())).map((name) => ({
				value: name,
				label: name,
			}));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const { sub, rest } = parseCommandArgs(args);
			try {
				switch (sub) {
					case "":
					case "pick": {
						if (!ctx.hasUI) {
							notify(ctx, describe());
							break;
						}
						await runPicker(
							state,
							{
								select: (title, options) => ctx.ui.select(title, options),
								input: (title, placeholder) => ctx.ui.input(title, placeholder),
								notify: (message, type) => ctx.ui.notify(message, type),
							},
							{ turnOn: () => turnOn(ctx), turnOff: () => state.disable(), changed: () => refresh(ctx) },
						);
						break;
					}
					case "on": {
						const error = turnOn(ctx);
						if (error) notify(ctx, `file-scope: ${error}`, "error");
						else
							notify(
								ctx,
								`file-scope ON (root ${state.canonicalRoot}). No grants yet: every AI tool call is blocked until you run /file-scope ro|rw <path> or /file-scope.`,
								"warning",
							);
						break;
					}
					case "off":
						state.disable();
						notify(ctx, "file-scope OFF. All grants discarded; tools behave normally.", "warning");
						break;
					case "status":
					case "list":
						notify(ctx, describe());
						break;
					case "ro":
					case "rw":
						grantFromCommand(ctx, sub, rest);
						break;
					case "revoke": {
						if (!rest) {
							notify(ctx, "Usage: /file-scope revoke <path>", "error");
							break;
						}
						const result = state.revoke(rest);
						if (result.ok) notify(ctx, `file-scope: revoked ${state.display(result.value.path, result.value.kind)}`);
						else notify(ctx, `file-scope: ${result.reason}`, "error");
						break;
					}
					case "help":
						notify(ctx, HELP);
						break;
					default:
						notify(ctx, `file-scope: unknown subcommand "${sub}".\n${HELP}`, "error");
				}
			} finally {
				refresh(ctx);
			}
		},
	});
}
