import { RefreshCw, RotateCcw, Trash2, X } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ResumableSessionSummary } from "../../shared/contracts/index.js";
import type { CommandOutcome } from "../hooks/useCrawlCommands";
import { useFocusHandoff } from "../hooks/useFocusHandoff";
import { ConfirmDialog } from "./ConfirmDialog";
import { Modal } from "./Modal";
import { Sticker } from "./Sticker";

interface ResumeSessionsPanelProps {
	sessions: ResumableSessionSummary[];
	isLoading: boolean;
	/** Why the list could not be read. The panel itself keeps why the server refused a resume or a delete. */
	fetchError: string | null;
	isActionPending: boolean;
	onRefresh: () => void;
	onDelete: (sessionId: string) => Promise<CommandOutcome<unknown>>;
	onClose: () => void;
	/** The panel closes only after a success. */
	onResume: (sessionId: string) => Promise<CommandOutcome<unknown>>;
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

export function ResumeSessionsPanel({
	sessions,
	isLoading,
	fetchError,
	isActionPending,
	onRefresh,
	onDelete,
	onClose,
	onResume,
}: Readonly<ResumeSessionsPanelProps>) {
	const canRefresh = !isLoading && !isActionPending;
	const refreshOnOpen = useEffectEvent(onRefresh);
	const refreshButton = useRef<HTMLButtonElement>(null);
	const handOver = useFocusHandoff(refreshButton);
	const [pendingDelete, setPendingDelete] = useState<ResumableSessionSummary | null>(null);
	const [refusal, setRefusal] = useState<string | null>(null);
	const error = refusal ?? fetchError;

	// The panel is mounted only while open, so opening it refreshes the list.
	useEffect(() => {
		refreshOnOpen();
	}, []);

	// ── Event handlers ─────────────────────────────────────────────────────────

	const settle = async (command: Promise<CommandOutcome<unknown>>) => {
		setRefusal(null);
		const outcome = await command;
		if (outcome && !outcome.ok) setRefusal(outcome.error);
		return outcome?.ok === true;
	};

	const handleResume = async (session: ResumableSessionSummary) => {
		if (isActionPending) return;
		if (await settle(onResume(session.id))) onClose();
	};

	const handleRefresh = () => {
		setRefusal(null);
		onRefresh();
	};

	return (
		<Modal labelledBy="resume-dialog-title" size="xl" onClose={onClose}>
			{/* ── Header ─────────────────────────────────────────────────────── */}
			<div className="saved-header">
				<h2 id="resume-dialog-title" className="dialog-heading">
					<Sticker name="folder" size={29} />
					Resume Crawl
				</h2>

				<form method="dialog" className="flex items-center gap-2">
					{/* The dialog focuses this button before the opening refresh starts. Keep it focusable. */}
					<button
						ref={refreshButton}
						type="button"
						onClick={canRefresh ? handleRefresh : undefined}
						aria-disabled={!canRefresh}
						className="p-2 rounded-full hover:bg-miku-teal/10 text-[var(--soft)] hover:text-miku-teal-dark transition-colors aria-disabled:opacity-40 aria-disabled:cursor-not-allowed"
						aria-label="Refresh session list"
						title="Refresh"
					>
						<RefreshCw className={`w-4 h-4 ${isLoading ? "motion-safe:animate-spin" : ""}`} />
					</button>
					<button
						type="submit"
						className="p-2 rounded-full hover:bg-miku-pink/10 text-[var(--soft)] hover:text-miku-pink transition-colors"
						aria-label="Close dialog"
					>
						<X size={18} />
					</button>
				</form>
			</div>

			{/* ── Body ───────────────────────────────────────────────────────── */}
			<div className="space-y-3">
				{/* Error state */}
				{error && (
					<div
						role="alert"
						className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-sm font-medium"
					>
						{error}
					</div>
				)}

				{/* Loading skeleton */}
				{isLoading && sessions.length === 0 && (
					<div className="space-y-2">
						{[1, 2].map((n) => (
							<div key={n} className="h-20 rounded-xl bg-miku-teal/5 motion-safe:animate-pulse" />
						))}
					</div>
				)}

				{/* Empty state */}
				{!isLoading && sessions.length === 0 && !error && (
					<div className="saved-empty">
						<div className="empty-sleeve" aria-hidden="true">
							<div className="sleepy-miku">
								<img src="/icons/miku-192.png" alt="" width="124" height="124" />
								<svg
									viewBox="0 0 192 192"
									fill="none"
									stroke="var(--ink)"
									strokeLinecap="round"
									aria-hidden="true"
								>
									<path d="M66 109q6 6 13 0m31 0q6 6 13 0" strokeWidth="4" />
									<path d="M89 118q3 5 6 0q3 5 6 0" strokeWidth="2.7" />
									<path
										d="M66 118l-2 3m8-3-2 3m48-3-2 3m8-3-2 3"
										strokeWidth="3"
										stroke="#f77992"
									/>
								</svg>
							</div>
							<img src="/icons/sleeve.svg" alt="" width="216" height="122" />
						</div>
						<p className="text-[var(--soft)] font-medium text-sm">No resumable crawls found.</p>
						<p className="text-[var(--soft)] text-xs mt-1">
							Paused and interrupted crawls appear here.
						</p>
					</div>
				)}

				{/* Session list */}
				{sessions.map((session) => (
					<article key={session.id} ref={handOver} className="saved-row">
						<div className="saved-info">
							<p title={session.target}>{session.target}</p>
							<div>
								<span>
									{session.counters.pagesScanned}{" "}
									{session.counters.pagesScanned === 1 ? "page" : "pages"} scanned
								</span>
								<span>
									{session.status === "paused" ? "Paused" : "Interrupted"}{" "}
									<time dateTime={session.updatedAt}>{formatRelativeTime(session.updatedAt)}</time>
								</span>
							</div>
						</div>
						<div className="session-actions">
							<button
								type="button"
								onClick={isActionPending ? undefined : () => setPendingDelete(session)}
								aria-disabled={isActionPending}
								className="p-2 rounded-xl text-[var(--soft)] hover:text-rose-700 hover:bg-rose-50 transition-colors aria-disabled:opacity-40 aria-disabled:cursor-not-allowed"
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
								aria-disabled={isActionPending}
								className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-miku-teal hover:bg-miku-teal-dark text-miku-text text-xs font-bold transition-colors aria-disabled:opacity-40 aria-disabled:cursor-not-allowed"
								aria-label={`Resume session for ${session.target}`}
							>
								<RotateCcw className="w-3.5 h-3.5" />
								Resume
							</button>
						</div>
					</article>
				))}
			</div>

			{/* ── Footer note ────────────────────────────────────────────────── */}
			{sessions.length > 0 && (
				<p className="mt-4 text-xs text-[var(--soft)] text-center font-medium">
					Resuming restores the saved settings and continues the queue.
				</p>
			)}
			{pendingDelete && (
				<ConfirmDialog
					title="Delete saved crawl?"
					message={`Delete the saved crawl for ${pendingDelete.target}?`}
					confirmLabel="Delete"
					onConfirm={() => {
						setPendingDelete(null);
						void settle(onDelete(pendingDelete.id));
					}}
					onCancel={() => setPendingDelete(null)}
				/>
			)}
		</Modal>
	);
}
