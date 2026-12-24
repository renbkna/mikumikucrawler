/**
 * The application as users run it, in a process of its own that a test can kill:
 *
 *   bun server/__tests__/appProcess.ts <database> <dist> <site port>
 *
 * Only DNS and the socket destination are replaced. Every hostname reaches the local site, which
 * tells its hosts apart by the Host header. The parent gets the application's port over IPC.
 */
import { createApp } from "../app.js";
import { createServerListenOptions } from "../config/listen.js";
import { createListenerTransport } from "../config/rateLimit.js";
import { PinnedHttpClient } from "../outbound/HttpClient.js";
import { spaStaticPlugin } from "../plugins/spaStatic.js";
import { CrawlManager } from "../runtime/CrawlManager.js";
import { EventStream } from "../runtime/EventStream.js";
import { createStorage } from "../storage/db.js";
import { silentLogger as logger } from "./runtimeFixture.js";

const [databasePath, distPath, sitePort] = process.argv.slice(2);
if (!databasePath || !distPath || !sitePort)
	throw new Error("Expected a database, the built frontend and the port of the site");

const httpClient = new PinnedHttpClient(
	{ resolveHost: async () => ["93.184.216.34"], assertPublicHostname: async () => {} },
	((input: string, init?: RequestInit) => {
		const { pathname, search } = new URL(input);
		return fetch(`http://127.0.0.1:${sitePort}${pathname}${search}`, init);
	}) as typeof fetch,
);
const storage = createStorage(databasePath);
const eventStream = new EventStream();
const crawlManager = new CrawlManager({
	logger,
	repos: storage.repos,
	eventStream,
	httpClient,
	storageBudget: storage.budget,
});
let server: Bun.Server<unknown> | undefined;
const app = createApp({
	logger,
	storage,
	eventStream,
	crawlManager,
	transport: createListenerTransport(() => server),
}).use(spaStaticPlugin({ distPath }));
await app.modules;
server = Bun.serve({ ...createServerListenOptions(0, true), fetch: (r) => app.fetch(r) });
crawlManager.recoverOrphanedActiveCrawls();
process.send?.(server.port);
