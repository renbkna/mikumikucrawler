/// <reference types="vite/client" />

interface ImportMetaEnv {
	readonly VITE_BACKEND_URL?: string;
}

interface Document {
	/** Optional because only some browsers ship it yet; callers feature-detect before calling. */
	ariaNotify?(announcement: string, options?: { priority?: "normal" | "high" }): void;
}
