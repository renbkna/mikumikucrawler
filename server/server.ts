import { type AppDependencies, createApp, createDefaultAppDependencies } from "./app.js";
import { config } from "./config/env.js";
import { createServerListenOptions } from "./config/listen.js";
import { setupLogging } from "./config/logging.js";
import { createListenerTransport } from "./config/rateLimit.js";
import { createStartupGate } from "./startupGate.js";

const logger = await setupLogging();
const started = await (async () => {
	let dependencies: AppDependencies | undefined;
	const gate = createStartupGate();
	const bootstrap = gate.listener;
	const listenerOwned = Promise.withResolvers<void>();
	const application = listenerOwned.promise.then(async () => {
		dependencies = createDefaultAppDependencies(
			logger,
			createListenerTransport(() => bootstrap.server ?? undefined),
		);
		const app = createApp(dependencies);
		await app.modules;
		return app;
	});

	try {
		const listeningApp = bootstrap.listen(
			createServerListenOptions(config.port, config.allowLocalhostTargets),
		);
		listenerOwned.resolve();
		gate.open(await application);
		if (!dependencies) throw new Error("Application dependencies did not initialize");
		dependencies.crawlManager.recoverOrphanedActiveCrawls();
		logger.info(
			{
				port: listeningApp.server?.port ?? config.port,
				frontendOrigin: config.frontendOrigin,
				env: config.env,
			},
			"server started",
		);
		return { dependencies, instance: listeningApp };
	} catch (error) {
		logger.fatal({ err: error, port: config.port }, "server failed to start");
		if (bootstrap.server) await bootstrap.stop(true);
		dependencies?.eventStream.close();
		dependencies?.storage.close();
		process.exit(1);
	}
})();

const { dependencies, instance } = started;
const crawlManager = dependencies.crawlManager;

/** Docker kills a container that is still running ten seconds after it was asked to stop. */
const CONNECTION_GRACE_MS = 3_000;

let isShuttingDown = false;
async function gracefulShutdown(signal: string): Promise<void> {
	if (isShuttingDown) return;
	isShuttingDown = true;
	logger.info(`${signal} received, shutting down gracefully`);
	const listenerDrain = instance.stop();
	await crawlManager.shutdownAll();
	dependencies.eventStream.close();
	// A client that left the network never takes the rest of its live stream. Clear the timer when
	// everybody is done, because a pending one would keep the process running.
	const graceEnds = setTimeout(() => {
		logger.warn("closing connections that are still open");
		void instance.stop(true);
	}, CONNECTION_GRACE_MS);
	await listenerDrain;
	clearTimeout(graceEnds);
	dependencies.storage.close();
	process.exitCode = 0;
}

// SIGHUP keeps its default, so closing the terminal ends the server and nohup still protects it.
// The next start finds the runs that were cut off and offers them for resuming.
process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => void gracefulShutdown("SIGINT"));
