#!/usr/bin/env node
/**
 * Isolated end-to-end smoke against the locally installed Pi CLI (expects 1.8.0).
 *
 * - Temp project + temp PI_CODING_AGENT_DIR: no user settings, packages, extensions,
 *   sessions, trust store, or credentials are read or written.
 * - --no-extensions: only this extension plus a test-only offline "faux" model
 *   provider are loaded (explicit -e). No network (--offline), no API keys.
 * - Drives real built-in tools through RPC and checks the tool results and disk.
 * - Optional coexistence pass with the owner's bash-guard extension (read-only use,
 *   both load orders) when it exists at ~/.pi/agent/extensions/bash-guard/index.ts.
 *
 * Usage: node test/smoke-rpc.mjs            (PI_BIN=/path/to/pi to override)
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { makeFixture } from "./helpers.ts";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PI = process.env.PI_BIN ?? "pi";
const EXPECTED_VERSION = "1.8.0";
const TIMEOUT_MS = 30_000;
const stripAnsi = (s) => String(s ?? "").replace(/\x1b\[[0-9;]*m/g, "").replaceAll("\u00A0", " ");

const version = execFileSync(PI, ["--version"], { encoding: "utf8" }).trim();
console.log(`pi --version: ${version}`);
if (version !== EXPECTED_VERSION) console.warn(`WARNING: expected Pi ${EXPECTED_VERSION}`);

class RpcPi {
	constructor(cwd, agentDir, extraExtensions = { before: [], after: [] }) {
		const args = [
			"--mode", "rpc", "--no-session", "--offline", "--no-approve",
			"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes",
			...extraExtensions.before.flatMap((p) => ["-e", p]),
			"-e", path.join(repo, "index.ts"),
			...extraExtensions.after.flatMap((p) => ["-e", p]),
			"-e", path.join(repo, "test/fixtures/faux-provider.ts"),
			"--provider", "faux", "--model", "faux-scope",
			"--tools", "read,bash,edit,write,ls,grep,find",
		];
		this.proc = spawn(PI, args, {
			cwd,
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.events = [];
		this.waiters = [];
		this.uiAnswers = []; // [{ match: RegExp on title, value | cancel }]
		this.stderr = "";
		this.nextId = 0;
		let buffer = "";
		this.proc.stdout.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			let nl;
			while ((nl = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, nl).replace(/\r$/, "");
				buffer = buffer.slice(nl + 1);
				if (!line.trim()) continue;
				let record;
				try {
					record = JSON.parse(line);
				} catch {
					continue;
				}
				this.onRecord(record);
			}
		});
		this.proc.stderr.on("data", (c) => (this.stderr += c.toString("utf8")));
	}
	onRecord(record) {
		this.events.push(record);
		if (record.type === "extension_ui_request" && ["select", "input", "confirm", "editor"].includes(record.method)) {
			const answer = this.uiAnswers.shift();
			if (!answer) {
				this.write({ type: "extension_ui_response", id: record.id, cancelled: true });
			} else if (answer.cancel) {
				this.write({ type: "extension_ui_response", id: record.id, cancelled: true });
			} else {
				const value = record.options ? record.options.find((o) => o.startsWith(answer.value)) : answer.value;
				if (value === undefined) {
					this.failure = `UI option "${answer.value}" not offered in ${JSON.stringify(record.options)}`;
					this.write({ type: "extension_ui_response", id: record.id, cancelled: true });
				} else this.write({ type: "extension_ui_response", id: record.id, value });
			}
		}
		for (const waiter of [...this.waiters]) {
			if (waiter.test(record)) {
				this.waiters.splice(this.waiters.indexOf(waiter), 1);
				waiter.resolve(record);
			}
		}
	}
	write(obj) {
		this.proc.stdin.write(JSON.stringify(obj) + "\n");
	}
	waitFor(test, label) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}\nstderr:\n${this.stderr}`)), TIMEOUT_MS);
			this.waiters.push({ test, resolve: (r) => (clearTimeout(timer), resolve(r)) });
		});
	}
	async command(cmd) {
		const id = `req-${++this.nextId}`;
		const response = this.waitFor((r) => r.type === "response" && r.id === id, `response ${cmd.type}`);
		this.write({ ...cmd, id });
		const r = await response;
		if (!r.success) throw new Error(`${cmd.type} failed: ${r.error}`);
		return r;
	}
	/** Send a prompt; if it starts a run, wait until agent_settled. Returns tool_execution_end events of the run. */
	async prompt(message) {
		const start = this.events.length;
		const r = await this.command({ type: "prompt", message });
		if (r.data?.disposition === "started" || r.data?.disposition === "queued") {
			if (!this.events.slice(start).some((e) => e.type === "agent_settled")) {
				await this.waitFor((e) => e.type === "agent_settled", `agent_settled for ${message.slice(0, 40)}`);
			}
		}
		if (this.failure) throw new Error(this.failure);
		return this.events.slice(start);
	}
	async tools(calls) {
		const events = await this.prompt(`TOOLS ${JSON.stringify(calls)}`);
		const ends = events.filter((e) => e.type === "tool_execution_end");
		assert.equal(ends.length, calls.length, `expected ${calls.length} tool results, got ${JSON.stringify(ends)}`);
		const byId = new Map(ends.map((e) => [e.toolCallId, e]));
		const starts = events.filter((e) => e.type === "tool_execution_start");
		return starts.map((s) => {
			const end = byId.get(s.toolCallId);
			const text = (end.result?.content ?? []).map((c) => c.text ?? "").join("");
			return { name: s.toolName, isError: end.isError === true, text };
		});
	}
	lastStatus() {
		const s = this.events.filter((e) => e.type === "extension_ui_request" && e.method === "setStatus" && e.statusKey === " file-scope");
		return s.length ? stripAnsi(s.at(-1).statusText) : undefined;
	}
	lastNotify() {
		const s = this.events.filter((e) => e.type === "extension_ui_request" && e.method === "notify");
		return s.length ? s.at(-1).message : undefined;
	}
	async close() {
		this.proc.stdin.end();
		await new Promise((resolve) => {
			const t = setTimeout(() => (this.proc.kill("SIGTERM"), resolve()), 10_000);
			this.proc.on("exit", () => (clearTimeout(t), resolve()));
		});
	}
}

const checks = [];
function check(name, fn) {
	checks.push(name);
	try {
		fn();
		console.log(`  ok   ${name}`);
	} catch (error) {
		console.log(`  FAIL ${name}`);
		throw error;
	}
}

async function scenario(label, extra) {
	console.log(`\n# scenario: ${label}`);
	const fx = makeFixture();
	const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-file-scope-agentdir-"));
	const pi = new RpcPi(fx.root, agentDir, extra);
	try {
		await pi.waitFor((r) => r.type === "extension_ui_request" && r.method === "setStatus" && r.statusKey === " file-scope", "initial status");
		check("startup status is OFF", () => assert.equal(pi.lastStatus(), "FS OFF"));

		const state = await pi.command({ type: "get_state" });
		check("faux model active", () => assert.equal(state.data?.model?.id, "faux-scope"));

		let r = await pi.tools([
			{ name: "read", arguments: { path: "../outside/secret.txt" } },
			{ name: "bash", arguments: { command: "echo off-ok" } },
		]);
		check("OFF: read outside project works (no behavior change)", () => assert.ok(!r[0].isError && r[0].text.includes("OUTSIDE SECRET"), JSON.stringify(r[0])));
		check("OFF: bash works", () => assert.ok(!r[1].isError && r[1].text.includes("off-ok"), JSON.stringify(r[1])));

		await pi.prompt("/file-scope on");
		check("ON status with zero grants", () => assert.equal(pi.lastStatus(), "FS ON ro:0 rw:0"));

		r = await pi.tools([
			{ name: "read", arguments: { path: "README.md" } },
			{ name: "bash", arguments: { command: "echo should-not-run > bash-ran.txt" } },
			{ name: "ls", arguments: {} },
			{ name: "grep", arguments: { pattern: "content" } },
			{ name: "find", arguments: { pattern: "*.md" } },
			{ name: "write", arguments: { path: "new.txt", content: "x" } },
		]);
		check("ON/no grants: every call blocked by file-scope", () => {
			for (const t of r) assert.ok(t.isError && t.text.includes("file-scope"), JSON.stringify(t));
		});
		check("ON: bash really did not run", () => assert.ok(!fs.existsSync(path.join(fx.root, "bash-ran.txt"))));
		check("ON: write really did not happen", () => assert.ok(!fs.existsSync(path.join(fx.root, "new.txt"))));

		await pi.prompt("/file-scope ro docs");
		await pi.prompt('/file-scope rw "my dir"');
		check("status counts after ro+rw", () => assert.equal(pi.lastStatus(), "FS ON ro:1 rw:1"));

		r = await pi.tools([
			{ name: "read", arguments: { path: "docs/a.txt" } },
			{ name: "write", arguments: { path: "docs/new.txt", content: "nope" } },
			{ name: "write", arguments: { path: "my dir/new file.txt", content: "created by smoke\n" } },
			{ name: "edit", arguments: { path: "my dir/x y.txt", edits: [{ oldText: "content", newText: "edited" }] } },
			{ name: "read", arguments: { path: "docs/out" } },
			{ name: "read", arguments: { path: "docs/outdir/secret.txt" } },
			{ name: "read", arguments: { path: "../outside/secret.txt" } },
			{ name: "read", arguments: { path: ".git/config" } },
		]);
		check("read in ro folder allowed", () => assert.ok(!r[0].isError && r[0].text.includes("content of project/docs/a.txt"), JSON.stringify(r[0])));
		check("write in ro folder blocked", () => assert.ok(r[1].isError && /read-only/.test(r[1].text), JSON.stringify(r[1])));
		check("write (new file, spaces) in rw folder allowed", () => assert.ok(!r[2].isError, JSON.stringify(r[2])));
		check("edit in rw folder allowed", () => assert.ok(!r[3].isError, JSON.stringify(r[3])));
		check("symlink to outside file blocked", () => assert.ok(r[4].isError && /outside/.test(r[4].text), JSON.stringify(r[4])));
		check("symlinked folder to outside blocked", () => assert.ok(r[5].isError && /outside/.test(r[5].text), JSON.stringify(r[5])));
		check("../ escape blocked", () => assert.ok(r[6].isError && /outside/.test(r[6].text), JSON.stringify(r[6])));
		check(".git not granted", () => assert.ok(r[7].isError && /no grant/.test(r[7].text), JSON.stringify(r[7])));
		check("disk: rw write landed, ro write did not", () => {
			assert.equal(fs.readFileSync(path.join(fx.root, "my dir/new file.txt"), "utf8"), "created by smoke\n");
			assert.equal(fs.readFileSync(path.join(fx.root, "my dir/x y.txt"), "utf8"), "edited of project/my dir/x y.txt\n");
			assert.ok(!fs.existsSync(path.join(fx.root, "docs/new.txt")));
		});

		// Picker over RPC (ctx.ui.select): browse root, pick README.md read-only.
		pi.uiAnswers.push(
			{ value: "Browse project files and folders" },
			{ value: "README.md" },
			{ value: "Read-only (ro)" },
			{ cancel: true }, // leave browse
			{ value: "Done" },
		);
		await pi.prompt("/file-scope");
		check("picker granted README.md read-only", () => assert.equal(pi.lastStatus(), "FS ON ro:2 rw:1"));
		const pickerSelects = pi.events.filter((e) => e.type === "extension_ui_request" && e.method === "select");
		check("picker hides node_modules/.git and lists one level", () => {
			const browse = pickerSelects.find((e) => e.title.startsWith("Browse"));
			assert.ok(browse.options.includes("docs/  [ro]"), JSON.stringify(browse.options));
			assert.ok(!browse.options.some((o) => o.startsWith("node_modules") || o.startsWith(".git/")));
			assert.ok(!browse.options.some((o) => o.includes("deep.txt")));
		});
		r = await pi.tools([{ name: "read", arguments: { path: "README.md" } }, { name: "write", arguments: { path: "README.md", content: "x" } }]);
		check("picker grant effective (read ok, write blocked)", () => assert.ok(!r[0].isError && r[1].isError, JSON.stringify(r)));

		await pi.prompt("/file-scope revoke docs");
		check("revoke updates status", () => assert.equal(pi.lastStatus(), "FS ON ro:1 rw:1"));

		await pi.command({ type: "new_session" });
		if (pi.lastStatus() !== "FS OFF") await pi.waitFor(() => pi.lastStatus() === "FS OFF", "OFF after new_session");
		check("new_session resets to OFF", () => assert.equal(pi.lastStatus(), "FS OFF"));
		r = await pi.tools([{ name: "bash", arguments: { command: "echo after-new-ok" } }]);
		check("after reset, bash works again", () => assert.ok(!r[0].isError && r[0].text.includes("after-new-ok"), JSON.stringify(r[0])));

		await pi.prompt("/file-scope on");
		await pi.prompt("/file-scope off");
		r = await pi.tools([{ name: "read", arguments: { path: "README.md" } }]);
		check("off restores normal behavior", () => assert.ok(!r[0].isError && pi.lastStatus() === "FS OFF"));
	} finally {
		await pi.close();
		fx.cleanup();
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
}

await scenario("file-scope only", { before: [], after: [] });

const bashGuard = path.join(os.homedir(), ".pi/agent/extensions/bash-guard/index.ts");
if (fs.existsSync(bashGuard)) {
	for (const order of ["before", "after"]) {
		console.log(`\n# coexistence: bash-guard loaded ${order} file-scope`);
		const fx = makeFixture();
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-file-scope-agentdir-"));
		const pi = new RpcPi(fx.root, agentDir, order === "before" ? { before: [bashGuard], after: [] } : { before: [], after: [bashGuard] });
		try {
			await pi.waitFor((rec) => rec.type === "extension_ui_request" && rec.method === "setStatus" && rec.statusKey === " file-scope", "initial status");
			const commands = await pi.command({ type: "get_commands" });
			const names = (commands.data?.commands ?? commands.data ?? []).map((c) => c.name);
			check(`[${order}] bash-guard and file-scope both loaded`, () => {
				assert.ok(names.includes("bash-guard"), JSON.stringify(names));
				assert.ok(names.includes("file-scope"), JSON.stringify(names));
			});
			let r = await pi.tools([{ name: "bash", arguments: { command: "echo bg-off-ok" } }]);
			check(`[${order}] OFF: bash allowed (bash-guard default disabled mode)`, () => assert.ok(!r[0].isError && r[0].text.includes("bg-off-ok"), JSON.stringify(r[0])));
			await pi.prompt("/file-scope on");
			await pi.prompt("/file-scope rw .");
			r = await pi.tools([{ name: "bash", arguments: { command: "echo bypass > bg.txt" } }, { name: "read", arguments: { path: "README.md" } }]);
			check(`[${order}] ON: bash still blocked by file-scope`, () => assert.ok(r[0].isError && r[0].text.includes("file-scope"), JSON.stringify(r[0])));
			check(`[${order}] ON: bash did not run`, () => assert.ok(!fs.existsSync(path.join(fx.root, "bg.txt"))));
			check(`[${order}] ON: granted read still works`, () => assert.ok(!r[1].isError, JSON.stringify(r[1])));
		} finally {
			await pi.close();
			fx.cleanup();
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	}
} else {
	console.log("\n# coexistence: bash-guard not found; skipped");
}

console.log(`\nsmoke: ${checks.length} checks passed`);
