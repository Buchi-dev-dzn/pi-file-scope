import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { FileScopeState, nonInheritableSegment, normalizeRawPath, isWithin } from "../src/policy.ts";
import { makeFixture } from "./helpers.ts";

const fx = makeFixture();
after(() => fx.cleanup());
const realRoot = fs.realpathSync.native(fx.root);
const builtin = () => true;

let state: FileScopeState;
beforeEach(() => {
	state = new FileScopeState();
});

function on(): void {
	const result = state.enable(fx.root);
	assert.ok(result.ok, JSON.stringify(result));
}

function call(toolName: string, input: unknown, opts: { cwd?: string; isBuiltinTool?: (n: string) => boolean } = {}) {
	return state.evaluate({ toolName, input, cwd: opts.cwd ?? fx.root, isBuiltinTool: opts.isBuiltinTool ?? builtin });
}

function grant(raw: string, mode: "ro" | "rw") {
	const result = state.grant(raw, mode);
	assert.ok(result.ok, `grant ${raw}: ${JSON.stringify(result)}`);
	return result.value;
}

function denied(decision: ReturnType<typeof call>, pattern?: RegExp) {
	assert.equal(decision.allow, false, `expected block, got ${JSON.stringify(decision)}`);
	if (pattern && !decision.allow) assert.match(decision.reason, pattern);
}

function allowed(decision: ReturnType<typeof call>, rewrite?: string) {
	assert.equal(decision.allow, true, `expected allow, got ${JSON.stringify(decision)}`);
	if (rewrite !== undefined && decision.allow) assert.equal(decision.rewritePath, rewrite);
}

describe("helpers", () => {
	test("isWithin compares whole components", () => {
		assert.ok(isWithin("/a/b", "/a/b"));
		assert.ok(isWithin("/a/b", "/a/b/c"));
		assert.ok(!isWithin("/a/b", "/a/bc"));
		assert.ok(!isWithin("/a/b", "/a"));
	});
	test("raw path normalization rejects ambiguous forms", () => {
		assert.equal(normalizeRawPath("@src/a.ts").ok, true);
		for (const bad of [undefined, 42, "", "@", "~/x", "~", "file:///etc/passwd", "a\0b", "a\u202Fb", "a\u00A0b"]) {
			assert.equal(normalizeRawPath(bad).ok, false, String(bad));
		}
	});
	test("non-inheritable names are case-insensitive", () => {
		assert.ok(nonInheritableSegment(".GIT"));
		assert.ok(nonInheritableSegment("Node_Modules"));
		assert.ok(nonInheritableSegment(".env"));
		assert.ok(nonInheritableSegment(".env.production"));
		assert.equal(nonInheritableSegment("src"), undefined);
		assert.equal(nonInheritableSegment(".environment"), undefined);
	});
});

describe("OFF", () => {
	test("OFF allows everything without rewriting input", () => {
		const input = { path: "../outside/secret.txt" };
		const decision = call("read", input);
		assert.deepEqual(decision, { allow: true });
		assert.deepEqual(input, { path: "../outside/secret.txt" });
		assert.deepEqual(call("bash", { command: "echo hi" }), { allow: true });
		assert.deepEqual(call("mcp__x__y", {}), { allow: true });
	});
	test("grants cannot be added while OFF", () => {
		assert.equal(state.grant("README.md", "ro").ok, false);
		assert.equal(state.revoke("README.md").ok, false);
	});
});

describe("ON with no grants", () => {
	test("blocks known file tools and every other tool", () => {
		on();
		assert.deepEqual(state.counts(), { ro: 0, rw: 0 });
		denied(call("read", { path: "README.md" }), /no grant/);
		denied(call("write", { path: "new.txt", content: "x" }), /no grant/);
		denied(call("edit", { path: "README.md", edits: [{ oldText: "a", newText: "b" }] }), /no grant/);
		for (const tool of ["bash", "powershell", "ls", "grep", "find", "codemode", "tool_search", "mcp__srv__tool", "ctx_execute", "Agent", "unknown"]) {
			denied(call(tool, { command: "echo hi", path: "README.md" }), /not allowed/);
		}
	});
	test("enable twice starts fresh", () => {
		on();
		grant("README.md", "ro");
		on();
		assert.deepEqual(state.counts(), { ro: 0, rw: 0 });
	});
	test("filesystem root is refused as project root", () => {
		assert.equal(state.enable("/").ok, false);
		assert.equal(state.enabled, false);
	});
});

describe("grants", () => {
	test("read-only file grant: read allowed and rewritten to canonical path; write blocked", () => {
		on();
		grant("README.md", "ro");
		const canonical = path.join(realRoot, "README.md");
		const input = { path: "README.md", offset: 1, limit: 5 };
		allowed(call("read", input), canonical);
		allowed(call("read", { path: "@README.md" }), canonical);
		allowed(call("read", { path: "./docs/../README.md" }), canonical);
		allowed(call("read", { path: path.join(fx.root, "README.md") }), canonical);
		allowed(call("read", { path: canonical }), canonical);
		denied(call("write", { path: "README.md", content: "x" }), /read-only/);
		denied(call("edit", { path: "README.md", edits: [] }), /read-only/);
		denied(call("read", { path: "docs/a.txt" }), /no grant/);
	});

	test("read/write folder grant covers descendants including new files and folders", () => {
		on();
		const g = grant("docs", "rw");
		assert.equal(g.kind, "dir");
		allowed(call("read", { path: "docs/a.txt" }));
		allowed(call("read", { path: "docs/sub/deep.txt" }));
		allowed(call("edit", { path: "docs/a.txt", edits: [{ oldText: "c", newText: "d" }] }));
		allowed(call("write", { path: "docs/new/nested/file.md", content: "x" }), path.join(realRoot, "docs/new/nested/file.md"));
		denied(call("read", { path: "docs" }), /folder/);
		denied(call("edit", { path: "docs/missing.txt", edits: [] }), /does not exist/);
		denied(call("read", { path: "README.md" }), /no grant/);
	});

	test("paths with spaces", () => {
		on();
		grant("my dir/x y.txt", "rw");
		allowed(call("read", { path: "my dir/x y.txt" }), path.join(realRoot, "my dir/x y.txt"));
		allowed(call("write", { path: "my dir/x y.txt", content: "z" }));
		denied(call("write", { path: "my dir/other.txt", content: "z" }));
	});

	test("most specific grant wins (ro file inside rw folder)", () => {
		on();
		grant("docs", "rw");
		grant("docs/a.txt", "ro");
		allowed(call("read", { path: "docs/a.txt" }));
		denied(call("write", { path: "docs/a.txt", content: "x" }), /read-only/);
		allowed(call("write", { path: "docs/sub/deep.txt", content: "x" }));
	});

	test("rw grant of a missing file allows creating exactly that file", () => {
		on();
		const g = grant("notes/todo.md", "rw");
		assert.equal(g.kind, "file");
		assert.equal(g.missingAtGrant, true);
		allowed(call("write", { path: "notes/todo.md", content: "x" }));
		denied(call("write", { path: "notes/other.md", content: "x" }));
		assert.equal(state.grant("missing-ro.txt", "ro").ok, false);
	});

	test("mode change and revoke", () => {
		on();
		grant("docs", "ro");
		grant("docs", "rw");
		assert.deepEqual(state.counts(), { ro: 0, rw: 1 });
		assert.ok(state.revoke("docs/").ok);
		assert.deepEqual(state.counts(), { ro: 0, rw: 0 });
		denied(call("read", { path: "docs/a.txt" }));
		grant("docs", "rw");
		assert.equal(state.revoke("docs/a.txt").ok, false, "revoking a file under a folder grant is not a carve-out");
	});

	test("disable discards grants", () => {
		on();
		grant("docs", "rw");
		state.disable();
		assert.equal(state.enabled, false);
		assert.deepEqual(state.counts(), { ro: 0, rw: 0 });
	});
});

describe("folder inheritance exclusions", () => {
	test("root folder grant does not reach .git, .pi, node_modules, .env*", () => {
		on();
		grant(".", "rw");
		allowed(call("read", { path: "src/app.ts" }));
		denied(call("read", { path: ".git/config" }), /no grant/);
		denied(call("read", { path: ".GIT/config" }), /no grant/);
		denied(call("write", { path: ".git/hooks/pre-commit", content: "x" }), /no grant/);
		denied(call("write", { path: ".pi/extensions/x.ts", content: "x" }), /no grant/);
		denied(call("write", { path: ".agents/skills/x/SKILL.md", content: "x" }), /no grant/);
		denied(call("read", { path: "node_modules/pkg/index.js" }), /no grant/);
		denied(call("read", { path: "src/.env" }), /no grant/);
		denied(call("read", { path: "src/.env.local" }), /no grant/);
		denied(call("write", { path: "src/NODE_MODULES/x.js", content: "x" }), /no grant/);
	});
	test("explicit grants inside excluded folders work", () => {
		on();
		grant(".git/config", "ro");
		allowed(call("read", { path: ".git/config" }));
		grant("node_modules", "ro");
		allowed(call("read", { path: "node_modules/pkg/index.js" }));
		grant("src/.env", "ro");
		allowed(call("read", { path: "src/.env" }));
	});
});

describe("escapes, links, and unknown forms", () => {
	test("outside and traversal paths are rejected even with a root grant", () => {
		on();
		grant(".", "rw");
		denied(call("read", { path: "../outside/secret.txt" }), /outside the project root/);
		denied(call("read", { path: path.join(fx.outside, "secret.txt") }), /outside the project root/);
		denied(call("write", { path: "../outside/new.txt", content: "x" }), /outside the project root/);
		denied(call("read", { path: "/etc/hosts" }), /outside the project root/);
		denied(call("read", { path: "~/.ssh/config" }), /home-relative/);
		denied(call("read", { path: "file:///etc/hosts" }), /file: URLs/);
		denied(call("read", { path: "README\u202F.md" }), /Unicode space/);
	});
	test("symlinks are judged by their real target", () => {
		on();
		grant(".", "rw");
		denied(call("read", { path: "docs/out" }), /outside the project root/);
		denied(call("read", { path: "docs/outdir/secret.txt" }), /outside the project root/);
		denied(call("write", { path: "docs/outdir/new.txt", content: "x" }), /outside the project root/);
		denied(call("write", { path: "dangling", content: "x" }), /dangling/);
		denied(call("write", { path: "dangling/x.txt", content: "x" }));
		allowed(call("read", { path: "docs/in" }), path.join(realRoot, "README.md"));
	});
	test("symlink aliases do not broaden a narrow grant", () => {
		on();
		grant("docs", "rw");
		denied(call("read", { path: "docs/in" }), /no grant/, ); // in -> README.md (not granted)
		grant("src", "ro");
		allowed(call("read", { path: "linkdir/app.ts" }), path.join(realRoot, "src/app.ts"));
		denied(call("write", { path: "linkdir/app.ts", content: "x" }), /read-only/);
	});
	test("grants through symlinks or wrong case are refused", () => {
		on();
		assert.match((state.grant("linkdir", "rw") as { reason: string }).reason, /symlink/);
		assert.match((state.grant("docs/in", "ro") as { reason: string }).reason, /symlink/);
		assert.equal(state.grant("docs/out", "ro").ok, false);
		assert.equal(state.grant("../outside", "ro").ok, false);
		assert.equal(state.grant("/", "ro").ok, false);
		if (fs.existsSync(path.join(fx.root, "DOCS"))) {
			// case-insensitive filesystem (default macOS)
			assert.equal(state.grant("DOCS", "rw").ok, false);
		}
	});
	test("hard links: read allowed when granted, writes refused", () => {
		on();
		grant("hard.txt", "ro");
		allowed(call("read", { path: "hard.txt" }));
		assert.equal(state.grant("hard.txt", "rw").ok, false);
		grant(".", "rw");
		denied(call("write", { path: "hard.txt", content: "x" }), /hard links/);
		denied(call("edit", { path: "hard.txt", edits: [] }), /hard links/);
	});
	test("special files are refused", { skip: !fs.existsSync(path.join(fx.root, "pipe")) }, () => {
		on();
		grant(".", "rw");
		denied(call("read", { path: "pipe" }), /regular file/);
		assert.equal(state.grant("pipe", "ro").ok, false);
	});
	test("unknown input shapes fail closed", () => {
		on();
		grant(".", "rw");
		denied(call("read", { path: "README.md", file_path: "/etc/hosts" }), /unexpected/);
		denied(call("write", { path: "x.txt", content: "x", append: true }), /unexpected/);
		denied(call("edit", { path: "README.md", edits: [], oldText: "a", newText: "b" }), /unexpected/);
		denied(call("read", { file_path: "README.md" }), /unexpected/);
		denied(call("read", {}), /missing/);
		denied(call("read", null), /not an object/);
		denied(call("read", ["README.md"]), /not an object/);
		denied(call("read", { path: 42 }), /not a string/);
		denied(call("toString", { path: "README.md" }), /not allowed/);
		denied(call("__proto__", { path: "README.md" }), /not allowed/);
	});
	test("overridden built-in tools fail closed", () => {
		on();
		grant(".", "rw");
		denied(call("read", { path: "README.md" }, { isBuiltinTool: () => false }), /not Pi's built-in/);
	});
	test("cwd change after enabling fails closed", () => {
		on();
		grant(".", "rw");
		denied(call("read", { path: "README.md" }, { cwd: path.join(fx.root, "docs") }), /working directory changed/);
	});
});
