export const MAX_API_REQUEST_BODY_BYTES = 16 * 1024;
/** Closes a connection without traffic, unless a request holds it open. */
export const IDLE_TIMEOUT_SECONDS = 10;

export function createServerListenOptions(port: number, allowLocalhostTargets = false) {
	return {
		hostname: allowLocalhostTargets ? "127.0.0.1" : "0.0.0.0",
		idleTimeout: IDLE_TIMEOUT_SECONDS,
		maxRequestBodySize: MAX_API_REQUEST_BODY_BYTES,
		port,
		reusePort: false,
	} as const;
}
