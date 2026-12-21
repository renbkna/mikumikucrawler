import { useCallback, useRef } from "react";
import type {
	CrawlExportFormat,
	CrawlOptions,
	CrawlRecoverySnapshot,
	CrawlSummary,
} from "../../shared/contracts";
import { crawlOptionsEqual, isActiveCrawlStatus } from "../../shared/contracts";
import { normalizeCanonicalHttpUrl } from "../../shared/url";
import {
	createCrawl,
	downloadCrawlExport,
	getCrawlRecoverySnapshot,
	stopCrawl as stopCrawlRequest,
} from "../api/crawls";
import { getApiErrorMessage } from "../api/errors";
import type { ApiFailure, ApiResult } from "../api/result";
import {
	crawlProgress,
	getCrawlCommandAvailability,
	isActiveRunPhase,
	isSavedMutation,
} from "./crawlControllerState";
import {
	recoverCrawl,
	settleRequest,
	type UseCrawlControllerOptions,
	useCrawlCommands,
} from "./useCrawlCommands";
import { useCrawlLiveConnection } from "./useCrawlLiveConnection";
import { useSavedCrawls } from "./useSavedCrawls";
import { useStoredPageSearch } from "./useStoredPageSearch";

function newCrawlId(): ReturnType<Crypto["randomUUID"]> {
	if (typeof crypto.randomUUID === "function") return crypto.randomUUID();

	// HTTP origins outside localhost have Web Crypto randomness but no randomUUID.
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	const hex = Array.from(bytes, (byte, index) => {
		const value = index === 6 ? (byte & 0x0f) | 0x40 : index === 8 ? (byte & 0x3f) | 0x80 : byte;
		return value.toString(16).padStart(2, "0");
	}).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface StartOperation {
	crawlId: string;
	options: CrawlOptions;
}

export function isStartOperationSettled(
	createFailure: ApiFailure,
	recovery: ApiResult<unknown>,
): boolean {
	return (
		createFailure.status === 422 ||
		recovery.ok ||
		(typeof createFailure.status === "number" && recovery.status === 404)
	);
}

export function useCrawlController({ addToast }: UseCrawlControllerOptions) {
	const commands = useCrawlCommands({ addToast });
	const { state, stateRef, dispatch, executeCommand, getControllerLifetimeSignal } = commands;
	const startOperationRef = useRef<StartOperation | null>(null);
	const pageSearch = useStoredPageSearch({
		crawlId: state.activeCrawlId,
		query: state.searchQuery,
		storedPageCount: state.storedPageCount,
		runPhase: state.runPhase,
	});

	const connectToEvents = useCrawlLiveConnection({
		activeCrawlId: state.activeCrawlId,
		connectionState: state.connectionState,
		runPhase: state.runPhase,
		readState: () => stateRef.current,
		dispatch,
		getLifetimeSignal: getControllerLifetimeSignal,
		onRecoveryError: (message) => addToast("warning", message),
	});

	const onResumeSnapshot = useCallback(
		(snapshot: CrawlRecoverySnapshot, source: "accepted" | "conflict") => {
			if (source === "accepted")
				dispatch({ type: "crawlAccepted", kind: "resume", data: snapshot });
			else dispatch({ type: "crawlRecoverySnapshotSynchronized", snapshot });
			if (
				stateRef.current.activeCrawlId !== snapshot.crawl.id ||
				!isActiveRunPhase(stateRef.current.runPhase)
			)
				return;
			if (source === "accepted") addToast("info", "Resuming saved crawl...");
			connectToEvents(snapshot.crawl.id);
		},
		[addToast, connectToEvents, dispatch, stateRef],
	);
	const { refreshResumableSessions, deleteResumableSession, resumeCrawl } = useSavedCrawls(
		commands,
		onResumeSnapshot,
	);
	const handleTargetChange = useCallback(
		(nextTarget: string) => {
			dispatch({
				type: "crawlOptionsChanged",
				crawlOptions: { ...stateRef.current.crawlOptions, target: nextTarget },
			});
		},
		[dispatch, stateRef],
	);

	const setCrawlOptions = useCallback(
		(crawlOptions: CrawlOptions) => dispatch({ type: "crawlOptionsChanged", crawlOptions }),
		[dispatch],
	);

	const releaseStartOperation = useCallback((operation: StartOperation) => {
		if (startOperationRef.current?.crawlId === operation.crawlId) {
			startOperationRef.current = null;
		}
	}, []);

	/** Creates the operation's crawl, or proves from durable state that an earlier attempt did. */
	const requestStart = useCallback(
		async (
			operation: StartOperation,
			signal: AbortSignal,
		): Promise<ApiResult<CrawlSummary | CrawlRecoverySnapshot>> => {
			const result = await settleRequest(() =>
				createCrawl(operation.crawlId, operation.options, signal),
			);
			if (result.ok) {
				if (!isActiveCrawlStatus(result.data.status)) {
					// An idempotent retry may find a run that ended before we could subscribe.
					const snapshot = await getCrawlRecoverySnapshot(operation.crawlId, signal);
					if (snapshot.ok) releaseStartOperation(operation);
					return snapshot;
				}
				releaseStartOperation(operation);
				return result;
			}
			if (signal.aborted) return result;

			const recovery = await recoverCrawl(operation.crawlId, signal);
			if (signal.aborted) return result;
			if (recovery.ok && crawlOptionsEqual(recovery.data.crawl.options, operation.options)) {
				releaseStartOperation(operation);
				return recovery;
			}
			if (isStartOperationSettled(result, recovery)) {
				releaseStartOperation(operation);
			}
			return result;
		},
		[releaseStartOperation],
	);

	const startCrawl = useCallback(async (): Promise<"started" | "recovered" | "failed"> => {
		if (getControllerLifetimeSignal().aborted) return "failed";
		const { crawlOptions } = stateRef.current;
		if (!crawlOptions.target.trim()) {
			addToast("error", "Please enter a target URL!");
			return "failed";
		}
		const validationResult = normalizeCanonicalHttpUrl(crawlOptions.target);
		if ("error" in validationResult) {
			addToast("error", validationResult.error);
			return "failed";
		}
		const options = { ...crawlOptions, target: validationResult.url };
		const outcome = await executeCommand<CrawlSummary | CrawlRecoverySnapshot>("start", {
			request: async (signal) => {
				if (options.target !== crawlOptions.target)
					dispatch({ type: "crawlOptionsChanged", crawlOptions: options });
				const previous = startOperationRef.current;
				if (previous) {
					if (crawlOptionsEqual(previous.options, options)) return requestStart(previous, signal);
					// Only a read can reconcile an older launch after edits. Reposting
					// its ID would create work with settings the user has replaced.
					const recovered = await getCrawlRecoverySnapshot(previous.crawlId, signal);
					signal.throwIfAborted();
					if (!recovered.ok && recovered.status !== 404) return recovered;
					releaseStartOperation(previous);
					if (recovered.ok && isActiveCrawlStatus(recovered.data.crawl.status)) {
						addToast(
							"warning",
							"The previous crawl is still active. Showing it now. Your edited crawl has not started.",
						);
						return recovered;
					}
				}
				const operation = { crawlId: newCrawlId(), options };
				startOperationRef.current = operation;
				return requestStart(operation, signal);
			},
			onSuccess: (data) => {
				dispatch({ type: "crawlAccepted", kind: "start", data });
				const crawl = "crawl" in data ? data.crawl : data;
				if (!isActiveCrawlStatus(crawl.status)) return;
				dispatch({
					type: "logAppended",
					message: "Crawl accepted. Connecting to live updates…",
					level: "info",
				});
				connectToEvents(crawl.id);
			},
		});
		if (!outcome?.ok) return "failed";
		const accepted = "crawl" in outcome.data ? outcome.data.crawl : outcome.data;
		return crawlOptionsEqual(accepted.options, options) ? "started" : "recovered";
	}, [
		addToast,
		connectToEvents,
		dispatch,
		executeCommand,
		getControllerLifetimeSignal,
		releaseStartOperation,
		requestStart,
		stateRef,
	]);

	const executeStopCommand = useCallback(
		async (kind: "stop" | "forceStop") => {
			const crawlId = stateRef.current.activeCrawlId;
			if (!crawlId) return;
			await executeCommand(kind, {
				request: (signal) => stopCrawlRequest(crawlId, kind === "stop" ? "pause" : "force", signal),
				onSuccess: (snapshot) => dispatch({ type: "crawlRecoverySnapshotSynchronized", snapshot }),
			});
		},
		[dispatch, executeCommand, stateRef],
	);
	const pauseCrawl = useCallback(() => executeStopCommand("stop"), [executeStopCommand]);
	const forceStopCrawl = useCallback(() => executeStopCommand("forceStop"), [executeStopCommand]);

	const exportCrawl = useCallback(
		async (crawlId: string, format: CrawlExportFormat) => {
			const signal = getControllerLifetimeSignal();

			try {
				const result = await downloadCrawlExport(crawlId, format, signal);
				if (signal.aborted) return;
				if (!result.ok) {
					addToast("error", result.error);
					return;
				}

				const url = URL.createObjectURL(result.data.blob);
				const anchor = document.createElement("a");
				anchor.href = url;
				anchor.download = result.data.filename;
				document.body.appendChild(anchor);
				anchor.click();
				setTimeout(() => {
					anchor.remove();
					URL.revokeObjectURL(url);
				}, 100);
				addToast("success", `${format.toUpperCase()} download ready`);
			} catch (error) {
				if (!signal.aborted) addToast("error", getApiErrorMessage(error));
			}
		},
		[addToast, getControllerLifetimeSignal],
	);

	const clearLogs = useCallback(() => dispatch({ type: "logsCleared" }), [dispatch]);
	const setSearchQuery = useCallback(
		(searchQuery: string) => dispatch({ type: "searchChanged", searchQuery }),
		[dispatch],
	);

	const availability = getCrawlCommandAvailability(state);

	return {
		target: state.crawlOptions.target,
		activeCrawlId: state.activeCrawlId,
		crawlOptions: state.crawlOptions,
		activeCrawlOptions: state.activeCrawlOptions,
		setCrawlOptions,
		handleTargetChange,
		stats: state.stats,
		results: state.results,
		stopReason: state.stopReason,
		queueStats: state.queueStats,
		crawledPages: state.crawledPages,
		storedPageCount: state.storedPageCount,
		progress: crawlProgress(state),
		runPhase: state.runPhase,
		logs: state.logs,
		clearLogs,
		searchQuery: state.searchQuery,
		setSearchQuery,
		searchResults: pageSearch.results,
		searchResultCount: pageSearch.count,
		isSearchingPages: pageSearch.isLoading,
		pageSearchError: pageSearch.error,
		...availability,
		connectionState: state.connectionState,
		resumableSessions: state.resumableSessions.items,
		resumableSessionsLoading: state.resumableSessions.isLoading,
		resumableSessionsError: state.resumableSessions.error,
		isSavedMutationPending: isSavedMutation(state.pendingCommand),
		refreshResumableSessions,
		deleteResumableSession,
		startCrawl,
		pauseCrawl,
		forceStopCrawl,
		resumeCrawl,
		exportCrawl,
	};
}
