import { Heart, History, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";
import type { ResumableSessionSummary } from "../../shared/contracts/index.js";
import { ConfirmDialog } from "./ConfirmDialog";
import { Modal } from "./Modal";

interface ResumeSessionsPanelProps {
	sessions: ResumableSessionSummary[];
	isLoading: boolean;
	fetchError: string | null;
	deletingId: string | null;
	resumingId: string | null;
	onRefresh: () => void;
	onDelete: (sessionId: string) => void;
	onClose: () => void;
	/**
	 * Called when the user confirms a session resume.
	 * The panel closes only after this returns success.
	 */
	onResume: (sessionId: string) => boolean | Promise<boolean>;
}

/** Returns a human-readable relative time string, e.g. "3h ago". */
function formatRelativeTime(isoDate: string): string {
	const diffMs = Date.now() - new Date(isoDate).getTime();
	const minutes = Math.floor(diffMs / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	return `${days}d ago`;
}

/** Shortens a URL to a readable length for display in the panel. */
function shortenUrl(url: string, maxLength = 45): string {
	try {
		const { hostname, pathname } = new URL(url);
		const display = `${hostname}${pathname}`;
		return display.length > maxLength ? `${display.slice(0, maxLength)}…` : display;
	} catch {
		return url.length > maxLength ? `${url.slice(0, maxLength)}…` : url;
	}
}

export function ResumeSessionsPanel({
	sessions,
	isLoading,
	fetchError,
	deletingId,
	resumingId,
	onRefresh,
	onDelete,
	onClose,
	onResume,
}: Readonly<ResumeSessionsPanelProps>) {
	const isActionPending = deletingId !== null || resumingId !== null;
	const refreshOnOpen = useEffectEvent(onRefresh);
	const [pendingDelete, setPendingDelete] = useState<ResumableSessionSummary | null>(null);

	// The panel is mounted only while open, so opening it refreshes the list.
	useEffect(() => {
		refreshOnOpen();
	}, []);

	// ── Event handlers ─────────────────────────────────────────────────────────

	const handleResume = async (session: ResumableSessionSummary) => {
		if (isActionPending) {
			return;
		}

		const resumed = await onResume(session.id);
		if (resumed) {
			onClose();
		}
	};

	return (
		<Modal labelledBy="resume-dialog-title" size="xl" onClose={onClose}>
			{/* ── Header ─────────────────────────────────────────────────────── */}
			<div className="flex items-center justify-between mb-6">
				<h2
					id="resume-dialog-title"
					className="text-xl font-bold gradient-text tracking-tight flex items-center gap-2"
				>
					<History className="text-miku-teal w-5 h-5" />
					Resume Crawl
				</h2>

				<div className="flex items-center gap-2">
					<button
						type="button"
						onClick={onRefresh}
						disabled={isLoading || isActionPending}
						className="p-2 rounded-full hover:bg-miku-teal/10 text-miku-muted hover:text-miku-teal-ink transition-colors disabled:opacity-40"
						aria-label="Refresh session list"
						title="Refresh"
					>
						<RefreshCw className={`w-4 h-4 ${isLoading ? "animate-spin" : ""}`} />
					</button>
					<button
						type="button"
						onClick={onClose}
						className="p-2 rounded-full hover:bg-miku-pink/10 text-miku-muted hover:text-miku-pink-ink transition-colors"
						aria-label="Close dialog"
					>
						✕
					</button>
				</div>
			</div>

			{/* ── Body ───────────────────────────────────────────────────────── */}
			<div className="space-y-3">
				{/* Error state */}
				{fetchError && (
					<div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-sm font-medium">
						{fetchError}
					</div>
				)}

				{/* Loading skeleton */}
				{isLoading && sessions.length === 0 && (
					<div className="space-y-2">
						{[1, 2].map((n) => (
							<div key={n} className="h-20 rounded-xl bg-miku-teal/5 animate-pulse" />
						))}
					</div>
				)}

				{/* Empty state */}
				{!isLoading && sessions.length === 0 && !fetchError && (
					<div className="py-12 text-center">
						<Heart className="text-miku-pink/30 mx-auto mb-3" size={40} fill="currentColor" />
						<p className="text-miku-muted font-medium text-sm">No resumable crawls found.</p>
						<p className="text-miku-muted text-xs mt-1">
							Paused and interrupted crawls appear here.
						</p>
					</div>
				)}

				{/* Session list */}
				{sessions.map((session) => (
					<div
						key={session.id}
						className="p-4 rounded-xl border border-miku-border bg-white/65 hover:border-miku-teal/25 transition-colors duration-200"
					>
						<div className="flex items-start justify-between gap-3">
							{/* Session info */}
							<div className="min-w-0 flex-1">
								<p className="font-bold text-miku-text text-sm truncate" title={session.target}>
									{shortenUrl(session.target)}
								</p>
								<div className="flex items-center gap-3 mt-1 flex-wrap">
									<span className="text-xs text-miku-muted font-medium">
										{session.pagesScanned} page
										{session.pagesScanned !== 1 ? "s" : ""} crawled
									</span>
									<span className="text-xs text-miku-muted">·</span>
									<span className="text-xs text-miku-muted font-medium">
										{session.status === "paused" ? "Paused" : "Interrupted"}{" "}
										{formatRelativeTime(session.updatedAt)}
									</span>
								</div>
							</div>

							{/* Actions */}
							<div className="flex items-center gap-2 shrink-0">
								<button
									type="button"
									onClick={() => setPendingDelete(session)}
									disabled={isActionPending}
									className="p-2 rounded-xl text-miku-muted hover:text-rose-700 hover:bg-rose-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
									aria-label={`Delete session for ${session.target}`}
									title="Delete session"
								>
									<Trash2 className="w-4 h-4" />
								</button>
								<button
									type="button"
									onClick={() => {
										void handleResume(session);
									}}
									disabled={isActionPending}
									className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-miku-teal-button hover:bg-miku-teal-button-hover text-white text-xs font-bold transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
									aria-label={`Resume session for ${session.target}`}
								>
									<RotateCcw className="w-3.5 h-3.5" />
									Resume
								</button>
							</div>
						</div>
					</div>
				))}
			</div>

			{/* ── Footer note ────────────────────────────────────────────────── */}
			{sessions.length > 0 && (
				<p className="mt-4 text-xs text-miku-muted text-center font-medium">
					Resume continues from the saved queue and restores the saved crawl settings for that
					session.
				</p>
			)}
			{pendingDelete && (
				<ConfirmDialog
					title="Delete saved crawl?"
					message={`Delete the saved crawl for ${pendingDelete.target}?`}
					confirmLabel="Delete"
					onConfirm={() => {
						setPendingDelete(null);
						onDelete(pendingDelete.id);
					}}
					onCancel={() => setPendingDelete(null)}
				/>
			)}
		</Modal>
	);
}
