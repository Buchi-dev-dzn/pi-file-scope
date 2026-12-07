import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Benign temp fixture:
 *   <base>/outside/secret.txt           (outside the project)
 *   <base>/project/                     (project root)
 *     README.md, docs/a.txt, "my dir/x y.txt", src/app.ts, src/.env, src/.GIT? no
 *     .git/config, node_modules/pkg/index.js, .pi/settings.json
 *     links: docs/out -> ../../outside/secret.txt, docs/in -> ../README.md,
 *            docs/outdir -> ../../outside, dangling -> ./nope, linkdir -> src
 *     hard: hard.txt (hardlinked to ../outside/hard-src.txt)
 *     fifo: pipe (named pipe)
 */
export function makeFixture(): { base: string; root: string; outside: string; cleanup: () => void } {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-file-scope-test-"));
	const root = path.join(base, "project");
	const outside = path.join(base, "outside");
	const w = (rel: string, content = `content of ${rel}\n`) => {
		const full = path.join(base, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content);
	};
	w("outside/secret.txt", "OUTSIDE SECRET\n");
	w("outside/hard-src.txt", "hard\n");
	w("project/README.md");
	w("project/docs/a.txt");
	w("project/docs/sub/deep.txt");
	w("project/my dir/x y.txt");
	w("project/src/app.ts");
	w("project/src/.env", "TOKEN=fake\n");
	w("project/src/.env.local", "TOKEN=fake\n");
	w("project/.git/config");
	w("project/node_modules/pkg/index.js");
	w("project/.pi/settings.json", "{}\n");
	fs.symlinkSync("../../outside/secret.txt", path.join(root, "docs/out"));
	fs.symlinkSync("../README.md", path.join(root, "docs/in"));
	fs.symlinkSync("../../outside", path.join(root, "docs/outdir"));
	fs.symlinkSync("./nope", path.join(root, "dangling"));
	fs.symlinkSync("src", path.join(root, "linkdir"));
	fs.linkSync(path.join(outside, "hard-src.txt"), path.join(root, "hard.txt"));
	try {
		execFileSync("mkfifo", [path.join(root, "pipe")]);
	} catch {
		// mkfifo unavailable: FIFO test is skipped by checking existence
	}
	return { base, root, outside, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}
