import type { Page } from "playwright";
import { type SiteRoutes, startScenario } from "../../../server/__tests__/crawlFixture.js";
import { silentLogger } from "../../../server/__tests__/runtimeFixture.js";
import { createApp } from "../../../server/app.js";
import { createServerListenOptions } from "../../../server/config/listen.js";
import { createListenerTransport } from "../../../server/config/rateLimit.js";
import { createStartupGate } from "../../../server/startupGate.js";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";

/** Mounts the controller hook alone: `c` is its latest value and `toasts` what it announced. */
const entry = `
import React from "react";
import { createRoot } from "react-dom/client";
import { useCrawlController } from ${JSON.stringify(new URL("../useCrawlController.ts", import.meta.url).pathname)};
window.toasts = [];
const addToast = (type, message) => window.toasts.push({ type, message });
function Probe() {
	window.c = useCrawlController({ addToast });
	return null;
}
window.root = createRoot(document.getElementById("root"));
window.root.render(React.createElement(Probe));
`;

type Scenario = ReturnType<typeof startScenario>;

/** Runs the controller with its own API client against the real application, which crawls `routes`. */
export async function withServedController(
	routes: SiteRoutes,
	run: (page: Page, scenario: Scenario) => Promise<void>,
): Promise<void> {
	await using scenario = startScenario(routes);
	const { listener, open } = createStartupGate();
	const app = createApp({
		logger: silentLogger,
		storage: scenario.storage,
		eventStream: scenario.eventStream,
		crawlManager: scenario.manager,
		transport: createListenerTransport(() => listener.server ?? undefined),
	});
	await app.modules;
	open(app);
	listener.listen(createServerListenOptions(0, true));
	try {
		await withBrowserProbe(
			{
				entry,
				resolveDir: import.meta.dir,
				origin: `http://127.0.0.1:${listener.server?.port}`,
				ready: "window.c && !c.resumableSessionsLoading",
			},
			(page) => run(page, scenario),
		);
	} finally {
		await listener.stop(true);
	}
}
