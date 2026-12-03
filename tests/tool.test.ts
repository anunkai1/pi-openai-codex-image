import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("typebox", () => {
	const id = (value: unknown) => value;
	return { default: { Object: id, String: id, Optional: id } };
});

const { default: register } = await import("../extensions/index.js");

type Result = { isError?: boolean; content: Array<{ text: string }>; details: Record<string, unknown> };
type Tool = { execute: (...args: unknown[]) => Promise<Result> };

function tool(): Tool {
	let found: Tool | undefined;
	register({ registerTool: (t: Tool) => (found = t) } as never);
	return found!;
}

describe("openai_codex_generate_image tool results", () => {
	const keys = ["HOME", "CODEX_HOME", "ACB_UPLOADS_DIR"];
	const original = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
	const realFetch = globalThis.fetch;
	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "poci-tool-"));
		process.env.HOME = root;
		process.env.CODEX_HOME = join(root, "no-codex");
		process.env.ACB_UPLOADS_DIR = join(root, "uploads");
	});
	afterEach(async () => {
		globalThis.fetch = realFetch;
		for (const [k, v] of Object.entries(original)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		await rm(root, { recursive: true, force: true });
	});

	async function seedPiLogin(): Promise<void> {
		const { mkdir, writeFile } = await import("node:fs/promises");
		await mkdir(join(root, ".pi", "agent"), { recursive: true });
		await writeFile(
			join(root, ".pi", "agent", "auth.json"),
			JSON.stringify({ "openai-codex": { access: "tok", expires: Date.now() + 3_600_000 } }),
		);
	}
	const run = (params: Record<string, unknown>) => tool().execute("call", params, undefined, undefined, undefined);

	it("flags a missing login as an error", async () => {
		const r = await run({ prompt: "a shed" });
		expect(r.isError).toBe(true);
	});

	it("flags missing prompt, invalid input_image and API failures as errors", async () => {
		await seedPiLogin();
		expect((await run({ prompt: "  " })).isError).toBe(true);
		expect((await run({ prompt: "x", input_image: "/nonexistent/file.png" })).isError).toBe(true);
		globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: "nope" } }), { status: 400 })) as unknown as typeof fetch;
		const r = await run({ prompt: "x" });
		expect(r.isError).toBe(true);
		expect(r.details.error).toMatch(/nope/);
	});

	it("flags an empty/undecodable image response as an error", async () => {
		await seedPiLogin();
		globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as unknown as typeof fetch;
		const r = await run({ prompt: "x" });
		expect(r.isError).toBe(true);
		expect(r.details.images).toEqual([]);
	});

	it("keeps multi-MB base64 out of the transcript details and saves the image under /uploads", async () => {
		await seedPiLogin();
		const big = Buffer.alloc(3 * 1024 * 1024, 7).toString("base64");
		globalThis.fetch = vi.fn(async () =>
			new Response(JSON.stringify({ data: [{ b64_json: big }], output_format: "png", size: "1024x1024", quality: "high", usage: { total_tokens: 5 } }), { status: 200 }),
		) as unknown as typeof fetch;
		const r = await run({ prompt: "x" });
		expect(r.isError).toBeUndefined();
		const serialised = JSON.stringify(r);
		expect(serialised).not.toContain(big.slice(0, 200));
		expect(serialised.length).toBeLessThan(2000);
		expect(r.details).toMatchObject({ model: "gpt-image-2", output_format: "png", size: "1024x1024", quality: "high", usage: { total_tokens: 5 } });
		expect(r.details).not.toHaveProperty("response");
		const images = r.details.images as string[];
		expect(images).toHaveLength(1);
		const files = await readdir(join(root, "uploads"));
		expect(images[0]).toBe(`/uploads/${files[0]}`);
	});
});
