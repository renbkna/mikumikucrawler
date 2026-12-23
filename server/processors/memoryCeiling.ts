import { EXTRACTION_CONSTANTS } from "../constants.js";

// Parsing blocks the thread of an extraction worker, so this second thread watches the memory of
// their process and ends it. Bun has no memory limit for a thread or a process.
setInterval(() => {
	if (process.memoryUsage.rss() > EXTRACTION_CONSTANTS.MAX_WORKER_BYTES)
		process.kill(process.pid, "SIGKILL");
}, 10);
