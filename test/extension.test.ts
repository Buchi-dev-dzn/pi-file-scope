/**
 * Event/command wiring tests with a minimal fake ExtensionAPI.
 * The real-Pi path is covered by test/smoke-rpc.mjs.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";
import fileScope, { STATUS_KEY, parseCommandArgs } from "../index.ts";
import { makeFixture } from "./helpers.ts";

const fx = makeFixture();
after(() => fx.cleanup());
const realRoot = fs.realpathSync.native(fx.root);

type Handler = (event: any, ctx: any) => any;

function setup(opts: { selects?: (string | undefined)[]; inputs?: (string | undefined)[]; hasUI?: boolean; builtin?: boolean } = {}) {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, any>();
	const statuses: (string | undefined)[] = [];
	const notes: string[] = [];
	const selectCalls: { title: string; options: string[] }[] = [];
	const selects = [...(opts.selects ?? [])];
	const inputs = [...(opts.inputs ?? [])];
	const pi = {
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
			return () => {};
		},
		registerCommand(name: string, options: any) {
			commands.set(name, options);
		},
		getAllTools() {
			const source = (name: string) => (opts.builtin === false ? { source: "extension", path: "/x.ts" } : { source: "builtin", path: `builtin:${name}` });
			return ["read", "write", "edit", "bash"].map((name) => ({ name, sourceInfo: source(name) }));
		},
		// Intentionally absent: appendEntry, sendMessage, registerTool — the extension must not persist or expose tools.
	};
	fileScope(pi as any);
	const ctx = {
		cwd: fx.root,
		hasUI: opts.hasUI ?? true,
		mode: "tui",
		ui: {
			theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
			setStatus: (key: string, text: string | undefined) => {
				assert.equal(key, STATUS_KEY);
				statuses.push(text);
			},
			notify: (message: string) => notes.push(message),
			select: async (title: string, options: string[]) => {
				selectCalls.push({ title, options });
				const next = selects.shift();
				if (next === undefined) return undefined;
				const match = options.find((o) => o === next || o.startsWith(next));
				assert.ok(match, `no option starting with ${JSON.stringify(next)} in ${JSON.stringify(options)}`);
				return match;
			},
			input: async () => inputs.shift(),
		},
	};
	const emit = async (name: string, event: any) => {
		let result;
		for (const h of handlers.get(name) ?? []) {
			result = await h(event, ctx);
			if (result?.block) return result;
		}
		return result;
	};
	const run = (args: string) => commands.get("file-scope").handler(args, ctx);
	const lastStatus = () => statuses.at(-1)?.replaceAll("\u00A0", " ");
	return { handlers, commands, statuses, notes, selectCalls, emit, run, lastStatus, ctx, pi };
}

test("registers exactly one command and no tools; argument parsing keeps spaces", () => {
	const h = setup();
	assert.deepEqual([...h.commands.keys()], ["file-scope"]);
	assert.deepEqual(parseCommandArgs('rw "my dir/x y.txt"'), { sub: "rw", rest: "my dir/x y.txt" });
	assert.deepEqual(parseCommandArgs("RO  my dir/x y.txt  "), { sub: "ro", rest: "my dir/x y.txt" });
	assert.deepEqual(parseCommandArgs(""), { sub: "", rest: "" });
	const completions = h.commands.get("file-scope").getArgumentCompletions("r");
	assert.deepEqual(completions.map((c: any) => c.value), ["ro", "rw", "revoke"]);
});

test("session_start shows OFF; OFF never blocks or mutates", async () => {
	const h = setup();
	await h.emit("session_start", { reason: "startup" });
	assert.equal(h.lastStatus(), "FS OFF");
	const input = { path: "../outside/secret.txt" };
	assert.equal(await h.emit("tool_call", { toolName: "read", toolCallId: "1", input }), undefined);
	assert.deepEqual(input, { path: "../outside/secret.txt" });
	assert.equal(await h.emit("tool_call", { toolName: "bash", toolCallId: "2", input: { command: "ls" } }), undefined);
});

test("on / ro / rw / revoke / status / off lifecycle", async () => {
	const h = setup();
	await h.emit("session_start", { reason: "startup" });
	await h.run("on");
	assert.equal(h.lastStatus(), "FS ON ro:0 rw:0");
	const blocked = await h.emit("tool_call", { toolName: "read", toolCallId: "1", input: { path: "README.md" } });
	assert.equal(blocked.block, true);
	assert.match(blocked.reason, /^file-scope: .*no grant/);
	const bash = await h.emit("tool_call", { toolName: "bash", toolCallId: "2", input: { command: "cat README.md" } });
	assert.equal(bash.block, true);

	await h.run("ro README.md");
	await h.run('rw "my dir"');
	assert.equal(h.lastStatus(), "FS ON ro:1 rw:1");
	const input = { path: "my dir/x y.txt", content: "hello" };
	assert.equal(await h.emit("tool_call", { toolName: "write", toolCallId: "3", input }), undefined);
	assert.equal(input.path, path.join(realRoot, "my dir/x y.txt"), "input path rewritten to the checked canonical path");
	const ro = await h.emit("tool_call", { toolName: "edit", toolCallId: "4", input: { path: "README.md", edits: [] } });
	assert.match(ro.reason, /read-only/);

	await h.run("status");
	assert.match(h.notes.at(-1)!, /\[ro\] README\.md/);
	assert.match(h.notes.at(-1)!, /\[rw\] my dir\//);

	await h.run("revoke README.md");
	assert.equal(h.lastStatus(), "FS ON ro:0 rw:1");
	await h.run("rw ../outside");
	assert.match(h.notes.at(-1)!, /outside the project root/);
	assert.equal(h.lastStatus(), "FS ON ro:0 rw:1");

	await h.run("off");
	assert.equal(h.lastStatus(), "FS OFF");
	assert.equal(await h.emit("tool_call", { toolName: "bash", toolCallId: "5", input: { command: "ls" } }), undefined);
	await h.run("rw docs");
	assert.match(h.notes.at(-1)!, /OFF/);
});

test("nested tool calls (parentToolCallId) are gated the same way", async () => {
	const h = setup();
	await h.run("on");
	const r = await h.emit("tool_call", { toolName: "read", toolCallId: "p/1", parentToolCallId: "p", input: { path: "README.md" } });
	assert.equal(r.block, true);
});

test("overridden built-in read is blocked while ON", async () => {
	const h = setup({ builtin: false });
	await h.run("on");
	await h.run("rw .");
	const r = await h.emit("tool_call", { toolName: "read", toolCallId: "1", input: { path: "README.md" } });
	assert.match(r.reason, /not Pi's built-in/);
});

test("reload/new/resume/fork reset to OFF with no grants", async () => {
	for (const reason of ["reload", "new", "resume", "fork"]) {
		const h = setup();
		await h.run("on");
		await h.run("rw .");
		await h.emit("session_shutdown", { reason });
		await h.emit("session_start", { reason });
		assert.equal(h.lastStatus(), "FS OFF", reason);
		assert.equal(await h.emit("tool_call", { toolName: "bash", toolCallId: "x", input: { command: "ls" } }), undefined);
	}
});

test("picker: turn on, browse lazily, grant folder rw, grant file ro, revoke", async () => {
	const h = setup({
		selects: [
			"Turn ON", // main (OFF)
			"Browse project", // main (ON)
			"docs/", // browse root
			"✓ Choose this folder: docs/", // browse docs
			"Read/write", // mode
			"a.txt", // file in docs
			"Read-only", // mode
			undefined, // escape docs -> back to root listing
			undefined, // escape root browse -> main
			"Edit grant: [rw] docs/", // main
			"Revoke this grant",
			"Done",
		],
	});
	await h.emit("session_start", { reason: "startup" });
	await h.run("");
	const titles = h.selectCalls.map((c) => c.title);
	assert.match(titles[0], /OFF/);
	const rootBrowse = h.selectCalls[2];
	assert.ok(rootBrowse.options.includes("docs/"));
	assert.ok(rootBrowse.options.includes("my dir/"));
	assert.ok(!rootBrowse.options.some((o) => o.startsWith("node_modules")), "dependency folder hidden");
	assert.ok(!rootBrowse.options.some((o) => o.startsWith(".git/")), "VCS folder hidden");
	assert.ok(rootBrowse.options.some((o) => o.startsWith(".pi/") && o.includes("(not inherited)")));
	assert.ok(rootBrowse.options.some((o) => o.startsWith("linkdir → symlink")));
	assert.match(rootBrowse.title, /2 dependency\/cache\/VCS folder\(s\) hidden/);
	assert.match(rootBrowse.title, /folder grant covers every file below it except/);
	assert.ok(!h.selectCalls[3].options.some((o) => o.startsWith("sub/deep")), "only one level listed");
	assert.equal(h.lastStatus(), "FS ON ro:1 rw:0");
	const r = await h.emit("tool_call", { toolName: "read", toolCallId: "1", input: { path: "docs/a.txt" } });
	assert.equal(r, undefined);
	const w = await h.emit("tool_call", { toolName: "write", toolCallId: "2", input: { path: "docs/a.txt", content: "" } });
	assert.match(w.reason, /no grant|read-only/);
});

test("picker: typed path with spaces", async () => {
	const h = setup({ selects: ["Type a path", "Read/write", "Done"], inputs: ["my dir/x y.txt"] });
	await h.run("on");
	await h.run("pick");
	assert.equal(h.lastStatus(), "FS ON ro:0 rw:1");
});

test("without UI, the bare command reports status instead of prompting", async () => {
	const h = setup({ hasUI: false });
	await h.run("");
	assert.equal(h.selectCalls.length, 0);
	assert.equal(h.statuses.length, 0);
});
