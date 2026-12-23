import { useCallback, useEffect, useEffectEvent, useRef } from "react";
import { type CrawlRecoverySnapshot, isResumableCrawlStatus } from "../../shared/contracts";
import {
	deleteCrawl,
	getCrawlRecoverySnapshot,
	listResumableCrawls,
	resumeCrawl as resumeCrawlRequest,
} from "../api/crawls";
import { canStartCommand, isActiveRunPhase, isSavedMutation } from "./crawlControllerState";
import type { useCrawlCommands } from "./useCrawlCommands";

export async function drainQueuedRefreshes(
	state: { queued: boolean },
	refresh: () => Promise<void>,
): Promise<void> {
	do {
		state.queued = false;
		await refresh();
	} while (state.queued);
}

export function useSavedCrawls(
	{
		state,
		stateRef,
		dispatch,
		executeCommand,
		getControllerLifetimeSignal,
	}: ReturnType<typeof useCrawlCommands>,
	onResumeSnapshot: (snapshot: CrawlRecoverySnapshot, source: "accepted" | "conflict") => void,
) {
	const refreshJob = useRef<{ controller: AbortController; queued: boolean } | null>(null);
	const cancelResumableRefresh = useCallback(() => {
		const job = refreshJob.current;
		if (!job) return;
		refreshJob.current = null;
		job.queued = false;
		job.controller.abort();
	}, []);
	// Resumes that may have been accepted although no answer and no snapshot arrived. The
	// server no longer lists such a crawl as resumable, so only this shows that it runs.
	const unansweredResumes = useRef(new Set<string>());
	/** Reads what became of a resume. Null if the crawl did not start or that is still unknown. */
	const recoverResume = useCallback(async (sessionId: string, signal: AbortSignal) => {
		const recovery = await getCrawlRecoverySnapshot(sessionId, signal);
		if (recovery.ok || recovery.status === 404) unansweredResumes.current.delete(sessionId);
		else unansweredResumes.current.add(sessionId);
		return recovery.ok && !isResumableCrawlStatus(recovery.data.crawl.status) ? recovery : null;
	}, []);
	const showUnansweredResume = useEffectEvent(async (signal: AbortSignal) => {
		for (const sessionId of Array.from(unansweredResumes.current)) {
			// Another run or command owns the monitor. This resume waits for a later refresh.
			if (!canStartCommand(stateRef.current, "resume")) return;
			const recovery = await recoverResume(sessionId, signal);
			if (signal.aborted) return;
			if (!recovery) continue;
			if (canStartCommand(stateRef.current, "resume")) onResumeSnapshot(recovery.data, "accepted");
			else unansweredResumes.current.add(sessionId);
		}
	});
	// A list read never blocks a user command. Mutations retire a read before it can restore a stale row.
	const refreshResumableSessions = useCallback(async () => {
		if (isSavedMutation(stateRef.current.pendingCommand)) return;
		if (refreshJob.current) {
			refreshJob.current.queued = true;
			return;
		}
		const job = { controller: new AbortController(), queued: false };
		refreshJob.current = job;
		const signal = AbortSignal.any([getControllerLifetimeSignal(), job.controller.signal]);
		try {
			await drainQueuedRefreshes(job, async () => {
				dispatch({ type: "resumableSessionsLoading" });
				await showUnansweredResume(signal);
				const result = await listResumableCrawls(signal);
				if (signal.aborted || refreshJob.current !== job) return;
				dispatch(
					result.ok
						? { type: "resumableSessionsLoaded", sessions: result.data }
						: { type: "resumableSessionsFailed", error: result.error },
				);
			});
		} finally {
			if (refreshJob.current === job) refreshJob.current = null;
		}
	}, [getControllerLifetimeSignal, dispatch, stateRef]);
	useEffect(() => {
		void refreshResumableSessions();
		return cancelResumableRefresh;
	}, [cancelResumableRefresh, refreshResumableSessions]);

	// A command, recovery or the live stream can be first to report settlement.
	const settledId = isActiveRunPhase(state.runPhase) ? null : state.activeCrawlId;
	useEffect(() => {
		if (settledId) void refreshResumableSessions();
	}, [settledId, refreshResumableSessions]);

	const resumeCrawl = useCallback(
		async (sessionId: string) => {
			const outcome = await executeCommand("resume", {
				request: async (signal) => {
					cancelResumableRefresh();
					const result = await resumeCrawlRequest(sessionId, signal);
					if (result.ok || signal.aborted) return result;
					const { status } = result;
					const rejected =
						status !== undefined && (status < 500 || status === 503 || status === 507);
					// "Already running" can be the answer to this tab's own unanswered resume.
					const alreadyResumed = status === 409 && unansweredResumes.current.has(sessionId);
					if (!rejected || alreadyResumed) {
						return (await recoverResume(sessionId, signal)) ?? result;
					}
					// An explicit rejection cannot establish a new selection. Another client
					// may have changed the currently displayed run, so refresh it in place.
					if (status === 404 || status === 409) {
						dispatch({ type: "resumableSessionUnavailable", sessionId });
						if (status === 409 && stateRef.current.activeCrawlId === sessionId) {
							const current = await getCrawlRecoverySnapshot(sessionId, signal);
							if (!signal.aborted && current.ok) onResumeSnapshot(current.data, "conflict");
						}
					}
					return result;
				},
				onSuccess: (snapshot) => {
					unansweredResumes.current.delete(sessionId);
					onResumeSnapshot(snapshot, "accepted");
				},
			});
			return outcome?.ok === true;
		},
		[onResumeSnapshot, cancelResumableRefresh, executeCommand, dispatch, stateRef, recoverResume],
	);

	const deleteResumableSession = useCallback(
		async (sessionId: string) => {
			const outcome = await executeCommand("delete", {
				request: (signal) => {
					cancelResumableRefresh();
					return deleteCrawl(sessionId, signal);
				},
				onSuccess: () => dispatch({ type: "resumableSessionDeleted", sessionId }),
			});
			// The server returns a bounded list. Deletion can reveal another saved run.
			if (outcome?.ok) void refreshResumableSessions();
			return outcome?.ok === true;
		},
		[cancelResumableRefresh, dispatch, executeCommand, refreshResumableSessions],
	);

	return {
		refreshResumableSessions,
		deleteResumableSession,
		resumeCrawl,
	};
}
