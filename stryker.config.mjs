import { existsSync } from "node:fs";

// The command runner has no per-test coverage. Keep the tests for each
// subsystem next to its production globs so each mutant has a bounded cost.
export const scopes = {
	crawl: {
		mutate: ["server/domain/crawl/*.ts", "server/domain/crawl/rendering/BrowserHost.ts"],
		tests: [
			"server/domain/crawl/__tests__",
			"server/__tests__/crawlScenarios.test.ts",
			"server/__tests__/hostPacing.test.ts",
			"server/__tests__/pageOutcomes.test.ts",
			"server/__tests__/redirects.test.ts",
		],
	},
	runtime: {
		mutate: ["server/runtime/*.ts"],
		tests: [
			"server/runtime/__tests__",
			"server/__tests__/crawlScenarios.test.ts",
			"server/__tests__/hostPacing.test.ts",
			"server/__tests__/storageFailures.test.ts",
			// They prove what CrawlManager answers to a command.
			"server/api/__tests__/createCrawl.test.ts",
			"server/api/__tests__/savedCrawls.test.ts",
		],
	},
	storage: {
		mutate: ["server/storage/*.ts", "server/storage/repos/*.ts", "server/domain/export/*.ts"],
		tests: ["server/storage/__tests__", "server/domain/export/__tests__"],
	},
	content: {
		mutate: ["server/processors/*.ts"],
		tests: ["server/processors/__tests__", "server/__tests__/pageOutcomes.test.ts"],
	},
	api: {
		mutate: [
			"server/api/*.ts",
			"server/plugins/*.ts",
			"server/contracts/*.ts",
			"server/app.ts",
			"server/errorHandling.ts",
			"server/startupGate.ts",
		],
		tests: [
			"server/api/__tests__",
			"server/plugins/__tests__",
			"server/__tests__/errorHandling.test.ts",
			"server/__tests__/startup.test.ts",
		],
	},
	transport: {
		mutate: [
			"server/config/*.ts",
			"server/outbound/*.ts",
			"server/utils/*.ts",
			"server/constants.ts",
		],
		tests: [
			"server/config/__tests__",
			"server/outbound/__tests__",
			"server/utils/__tests__",
			"server/domain/crawl/__tests__/fetchService.test.ts",
			"server/domain/crawl/__tests__/fetchedDocuments.test.ts",
			"server/domain/crawl/__tests__/responseStatus.test.ts",
			"server/domain/crawl/__tests__/robotsService.test.ts",
			"server/domain/crawl/__tests__/crawlState.test.ts",
		],
	},
	shared: {
		mutate: ["shared/*.ts", "shared/contracts/*.ts"],
		tests: [
			"shared/__tests__",
			"src/shared/__tests__/url.test.ts",
			"server/contracts/__tests__/semanticValidation.test.ts",
			"server/processors/__tests__/extractionUtils.test.ts",
			"server/config/__tests__/env.test.ts",
			"server/domain/crawl/__tests__/urlPolicy.test.ts",
			"src/api/__tests__",
		],
	},
	monitor: {
		mutate: [
			"src/api/*.ts",
			"src/hooks/crawlControllerReducer.ts",
			"src/hooks/crawlControllerState.ts",
			"src/constants.ts",
			"src/components/ActionButtons.tsx",
			"src/components/CrawlStatistics.tsx",
			"src/components/CrawlerForm.tsx",
			"src/components/ProgressBar.tsx",
		],
		tests: [
			"src/api/__tests__",
			"src/hooks/__tests__/crawlControllerState.test.ts",
			"src/hooks/__tests__/crawlProgress.test.ts",
			"src/hooks/__tests__/crawlSelection.test.ts",
			"src/hooks/__tests__/crawlSettlement.test.ts",
			"src/hooks/__tests__/stopCommands.test.ts",
			"src/components/__tests__/ActionButtons.test.tsx",
			"src/components/__tests__/CrawlStatistics.test.tsx",
			"src/components/__tests__/CrawlerForm.test.tsx",
			"src/components/__tests__/ProgressBar.test.tsx",
		],
	},
};

const scope = process.env.MUTATION_SCOPE ?? "crawl";
if (!Object.hasOwn(scopes, scope)) throw new Error(`Unknown mutation scope: ${scope}`);
const { mutate, tests } = scopes[scope];
for (const test of tests) {
	if (!existsSync(test)) throw new Error(`Missing mutation test input: ${test}`);
}

export default {
	testRunner: "command",
	commandRunner: { command: `bun test --bail ${tests.map((test) => `./${test}`).join(" ")}` },
	coverageAnalysis: "off",
	mutate,
	// Bun transpiles the sources. Stryker's project rewriter needs the
	// TypeScript 6 compiler API and the project has no external references.
	ignorePatterns: [
		"tsconfig.json",
		"dist",
		"public",
		".github",
		".env*",
		".aws",
		".codex",
		"data",
		"logs",
		"coverage",
		"reports",
		"*.db*",
		"*.sqlite*",
		"src/*.webp",
	],
	concurrency: 2,
	reporters: ["clear-text", "html", "json"],
	htmlReporter: { fileName: `reports/mutation/${scope}/index.html` },
	jsonReporter: { fileName: `reports/mutation/${scope}/mutation.json` },
};
