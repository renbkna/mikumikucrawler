import { describe, expect, expectTypeOf, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Static } from "typebox";
import { API_LIST_LIMIT_BOUNDS } from "../../../shared/contracts/http.js";
import type {
	CrawlCounters,
	CrawlEventEnvelope,
	CrawlOptions,
} from "../../../shared/contracts/index.js";
import {
	type CrawlCountersSchema,
	CrawlEventEnvelopeSchema,
	type CrawlOptionsSchema,
} from "../../../shared/contracts/schemas.js";
import { DEFAULT_BACKEND_PORT } from "../../../shared/deploymentDefaults.js";

const SERVER_CONTRACTS_DIR = join(import.meta.dir, "..");
const REPOSITORY_ROOT = join(SERVER_CONTRACTS_DIR, "../..");

function expectBackendPortProjections(source: string, patterns: RegExp[]): void {
	const projectedPorts = patterns.flatMap((pattern) =>
		[...source.matchAll(pattern)].flatMap((match) =>
			match
				.slice(1)
				.filter((value): value is string => value !== undefined)
				.map(Number),
		),
	);

	expect(projectedPorts.length).toBeGreaterThan(0);
	expect([...new Set(projectedPorts)]).toEqual([DEFAULT_BACKEND_PORT]);
}

describe("cross-boundary invariants", () => {
	test("checked-in deployment projections match the authoritative backend default", async () => {
		const [environmentExample, dockerfile, configuration, deployment] = await Promise.all([
			readFile(new URL("../../../.env.example", import.meta.url), "utf8"),
			readFile(new URL("../../../Dockerfile", import.meta.url), "utf8"),
			readFile(new URL("../../../docs/configuration.md", import.meta.url), "utf8"),
			readFile(new URL("../../../docs/deployment.md", import.meta.url), "utf8"),
		]);

		expectBackendPortProjections(environmentExample, [/^PORT=(\d+)$/gm]);
		expectBackendPortProjections(dockerfile, [/^ENV PORT=(\d+)$|^EXPOSE (\d+)$/gm]);
		for (const guide of [configuration, deployment]) {
			expectBackendPortProjections(guide, [
				/localhost:(\d+)/g,
				/^PORT=(\d+)$/gm,
				/-p (\d+):(\d+)/g,
				/backend owns port `(\d+)`/gi,
			]);
		}
	});

	test("container deployment pins and hardens one production browser runtime", async () => {
		const [dockerfile, dockerignore, renderer, readme, deployment, seccompProfile, packageJson] =
			await Promise.all([
				readFile(new URL("../../../Dockerfile", import.meta.url), "utf8"),
				readFile(new URL("../../../.dockerignore", import.meta.url), "utf8"),
				readFile(new URL("../../domain/crawl/rendering/BrowserHost.ts", import.meta.url), "utf8"),
				readFile(new URL("../../../README.md", import.meta.url), "utf8"),
				readFile(new URL("../../../docs/deployment.md", import.meta.url), "utf8"),
				readFile(new URL("../../../docker/seccomp_profile.json", import.meta.url)),
				readFile(new URL("../../../package.json", import.meta.url), "utf8"),
			]);
		const manifest = JSON.parse(packageJson) as {
			dependencies: Record<string, string>;
			devDependencies: Record<string, string>;
			packageManager: string;
		};
		const bunVersion = manifest.packageManager.match(/^bun@(\d+\.\d+\.\d+)$/)?.[1] ?? "";
		const playwrightVersion = manifest.dependencies.playwright;

		expect(bunVersion).not.toBe("");
		// Type releases can lag runtime patches; stay on the same minor without declaring newer APIs.
		const bunMinor = bunVersion.split(".").slice(0, 2).join(".");
		const bunTypesVersion = manifest.devDependencies["@types/bun"] ?? "";
		expect(bunTypesVersion).toMatch(/^\d+\.\d+\.\d+$/);
		expect(Bun.semver.satisfies(bunTypesVersion, `>=${bunMinor}.0 <=${bunVersion}`)).toBe(true);
		expect(readme).toContain(`Requires [Bun ${bunVersion}]`);
		expect(dockerfile).toContain(`ARG BUN_IMAGE=docker.io/oven/bun:${bunVersion}@sha256:`);
		expect(playwrightVersion).toMatch(/^\d+\.\d+\.\d+$/);
		expect(dockerfile).toMatch(
			/^ARG PLAYWRIGHT_IMAGE=mcr\.microsoft\.com\/playwright:v\d+\.\d+\.\d+-noble@sha256:[a-f0-9]{64}$/m,
		);
		expect(dockerfile).toContain(
			`ARG PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v${playwrightVersion}-noble@sha256:`,
		);
		expect(dockerfile).toContain("RUN bun install --frozen-lockfile --production --ignore-scripts");
		for (const buildOnlyDependency of ["@elysia/eden", "lucide-react", "react", "react-dom"]) {
			expect(manifest.dependencies).not.toHaveProperty(buildOnlyDependency);
			expect(manifest.devDependencies).toHaveProperty(buildOnlyDependency);
		}
		expect(dockerfile).toContain('VOLUME ["/app/data"]');
		expect(dockerfile).toContain("USER pwuser");
		expect(dockerfile).not.toContain("playwright/cli.js install");
		expect(renderer).toContain("chromiumSandbox: true");
		expect(renderer).not.toContain('"--no-sandbox"');
		expect(renderer).not.toContain('"--disable-setuid-sandbox"');
		for (const copy of dockerfile.matchAll(/^COPY (?!--from=)(?:--\S+\s+)*(.+)$/gm)) {
			for (const source of copy[1]?.trim().split(/\s+/).slice(0, -1) ?? []) {
				expect(existsSync(join(REPOSITORY_ROOT, source))).toBe(true);
			}
		}

		for (const pattern of [".env.*", "*.db", "*.sqlite", "*.sqlite3", "data/**"]) {
			expect(dockerignore).toContain(pattern);
		}
		expect(deployment).toContain("--security-opt seccomp=docker/seccomp_profile.json");
		expect(deployment).toContain("-v mikumikucrawler-data:/app/data");
		const profileHash = createHash("sha256").update(seccompProfile).digest("hex");
		expect(deployment).toContain(profileHash);
		const profile = JSON.parse(seccompProfile.toString()) as {
			defaultErrnoRet?: number;
			syscalls?: Array<{ action?: string; names?: string[] }>;
		};
		expect(profile.defaultErrnoRet).toBe(1);
		expect(profile.syscalls).toContainEqual(
			expect.objectContaining({
				action: "SCMP_ACT_ALLOW",
				names: ["clone", "setns", "unshare"],
			}),
		);
		expect(profile.syscalls?.flatMap(({ names }) => names ?? [])).not.toContain("socketcall");
	});

	test("browser contracts resolve without pulling the Elysia server into the client", async () => {
		const result = await Bun.build({
			entrypoints: [join(REPOSITORY_ROOT, "shared/contracts/index.ts")],
			target: "browser",
			plugins: [
				{
					name: "browser-contracts",
					setup(builder) {
						builder.onResolve({ filter: /^elysia(?:\/|$)/ }, () => {
							throw new Error("Keep Elysia request coercion in server/contracts");
						});
					},
				},
			],
		});
		if (!result.success)
			throw new AggregateError(result.logs, "Browser contracts failed to bundle");
		expect(result.outputs).toHaveLength(1);
	});

	test("shared runtime schemas own browser and server wire types", async () => {
		expect(existsSync(join(SERVER_CONTRACTS_DIR, "crawl.ts"))).toBe(false);
		expect(existsSync(join(SERVER_CONTRACTS_DIR, "events.ts"))).toBe(false);
		expect(API_LIST_LIMIT_BOUNDS).toEqual({ min: 1, max: 100 });
		expect(CrawlEventEnvelopeSchema).toBeDefined();
		expectTypeOf<CrawlOptions>().toEqualTypeOf<Static<typeof CrawlOptionsSchema>>();
		expectTypeOf<CrawlCounters>().toEqualTypeOf<Static<typeof CrawlCountersSchema>>();
		expectTypeOf<CrawlEventEnvelope>().toEqualTypeOf<Static<typeof CrawlEventEnvelopeSchema>>();

		const [validationSource, schemaSource] = await Promise.all([
			readFile(new URL("../../../shared/contracts/validation.ts", import.meta.url), "utf8"),
			readFile(new URL("../../../shared/contracts/schemas.ts", import.meta.url), "utf8"),
		]);
		expect(validationSource).not.toContain("TypeCompiler");
		expect(validationSource).not.toContain(".Compile(");
		expect(schemaSource).toContain('from "typebox/type"');
		expect(schemaSource).not.toContain('from "./http.js"');
		expect(schemaSource).not.toContain("t.Numeric(");
	});
});
