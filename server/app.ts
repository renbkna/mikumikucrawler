import { lookup } from "node:dns/promises";
import path from "node:path";
import { cors } from "@elysia/cors";
import { Elysia } from "elysia";
import { API_PATHS, isServerOwnedPath } from "../shared/contracts/index.js";
import { routeServicesPlugin } from "./api/context.js";
import { crawlsApi } from "./api/crawls.js";
import { healthApi } from "./api/health.js";
import { searchApi } from "./api/search.js";
import { sseApi } from "./api/sse.js";
import { isCorsOriginAllowed } from "./config/cors.js";
import { config } from "./config/env.js";
import type { AppLogger } from "./config/logging.js";
import { createClientKeyResolver, type RequestTransport } from "./config/rateLimit.js";
import { handleAppError } from "./errorHandling.js";
import { DefaultResolver, PinnedHttpClient } from "./outbound/HttpClient.js";
import { openapiPlugin } from "./plugins/openapi.js";
import { rateLimitPlugin } from "./plugins/rateLimit.js";
import { spaStaticPlugin } from "./plugins/spaStatic.js";
import { CrawlManager } from "./runtime/CrawlManager.js";
import { EventStream } from "./runtime/EventStream.js";
import { createStorage, type Storage } from "./storage/db.js";

const distPath = path.join(import.meta.dir, "..", "dist");

/**
 * The limit protects crawls and the database. The app's own files are cheap, and a refusal would
 * show raw JSON in place of the app.
 */
function isRateLimitExempt(request: Request): boolean {
	const { pathname } = new URL(request.url);
	return pathname === API_PATHS.health || !isServerOwnedPath(pathname);
}

/** Watching a crawl only reads. Its own budget keeps the requests that stop a crawl admitted. */
function requestBudget(request: Request): "read" | "command" {
	return request.method === "GET" || request.method === "HEAD" ? "read" : "command";
}

export interface AppDependencies {
	logger: AppLogger;
	storage: Storage;
	eventStream: EventStream;
	crawlManager: CrawlManager;
	transport: RequestTransport;
}

export function createDefaultAppDependencies(
	logger: AppLogger,
	transport: RequestTransport,
): AppDependencies {
	const storage = createStorage();
	let eventStream: EventStream | undefined;
	try {
		const resolver = new DefaultResolver(lookup, config.allowLocalhostTargets);
		const httpClient = new PinnedHttpClient(resolver);
		eventStream = new EventStream();
		const crawlManager = new CrawlManager({
			logger,
			repos: storage.repos,
			eventStream,
			httpClient,
			storageBudget: storage.budget,
			allowLocalhostSeed: config.allowLocalhostTargets,
		});

		return {
			logger,
			storage,
			eventStream,
			crawlManager,
			transport,
		};
	} catch (error) {
		eventStream?.close();
		storage.close();
		throw error;
	}
}

interface AppOptions {
	/** Serves `/openapi` and `/openapi/json`; the API is documented for development only. */
	exposeApiDocumentation?: boolean;
}

export function createApp(
	deps: AppDependencies,
	{ exposeApiDocumentation = config.isDevelopment }: AppOptions = {},
) {
	const resolveClientKey = createClientKeyResolver(config.isRender, deps.transport);
	const routeServices = routeServicesPlugin({
		crawlManager: deps.crawlManager,
		eventStream: deps.eventStream,
		repos: deps.storage.repos,
		resolveClientKey,
		holdOpen: deps.transport.holdOpen,
	});

	// Validate closed request schemas before unknown fields can be stripped.
	const app = new Elysia({ normalize: false })
		.decorate("logger", deps.logger)
		// Registered before any route or plugin: Elysia applies a hook only to routes added after it.
		.onError("global", ({ error, logger: requestLogger, status }) => {
			const response = handleAppError({
				error,
				logger: requestLogger,
			});

			return status(response.status, response.body);
		})
		.use(
			cors({
				origin: (request) => isCorsOriginAllowed(request.headers.get("origin"), config),
				credentials: false,
				// Browsers hide the name of an exported file from another origin unless told otherwise.
				exposeHeaders: ["content-disposition"],
			}),
		)
		.use(
			rateLimitPlugin({
				max: 100,
				windowMs: 60_000,
				// Two budgets for each of 10,000 clients.
				maxClients: 20_000,
				clientKey: (request) => `${requestBudget(request)} ${resolveClientKey(request)}`,
				isExempt: isRateLimitExempt,
			}),
		)
		.use(crawlsApi(routeServices))
		.use(sseApi(routeServices))
		.use(searchApi(routeServices))
		.use(healthApi(routeServices));

	if (exposeApiDocumentation) app.use(openapiPlugin(app));
	// Vite serves the frontend during development. A clean checkout has no dist yet.
	if (config.isProduction) app.use(spaStaticPlugin({ distPath }));
	return app;
}

export type App = ReturnType<typeof createApp>;
