import { startTransition, useEffect, useEffectEvent, useRef, useState } from "react";
import {
	type CrawlEventEnvelope,
	isActiveCrawlStatus,
	isSettledCrawlEventType,
} from "../../shared/contracts/index.js";
import { getCrawlRecoverySnapshot, subscribeToCrawlEvents } from "../api/crawls";
import type { CrawlControllerAction } from "./crawlControllerReducer";
import {
	type ConnectionState,
	type CrawlControllerState,
	isActiveRunPhase,
} from "./crawlControllerState";

const DURABLE_RECOVERY_RETRY_MS = 5_000;

type LiveState = Pick<CrawlControllerState, "activeCrawlId" | "lastSequence">;

/** Owns the selected stream and its state, bounded recovery concurrency, polling and stale callback rejection. */
export function useCrawlLiveConnection({
	activeCrawlId,
	runPhase,
	readState,
	dispatch,
	getLifetimeSignal,
	onRecoveryError,
}: Pick<CrawlControllerState, "activeCrawlId" | "runPhase"> & {
	readState(): LiveState;
	dispatch(action: CrawlControllerAction): void;
	getLifetimeSignal(): AbortSignal;
	onRecoveryError(message: string): void;
}) {
	const [connection, setConnection] = useState<ConnectionState>("disconnected");
	const subscriptionRef = useRef<{
		crawlId: string;
		controller: AbortController;
		stream: ReturnType<typeof subscribeToCrawlEvents>;
	} | null>(null);
	const durableSyncRef = useRef<{
		crawlId: string;
		controller: AbortController;
		queued: boolean;
	} | null>(null);
	const [retryCrawlId, setRetryCrawlId] = useState<string | null>(null);
	const durableSyncErrorCrawlIdRef = useRef<string | null>(null);
	const closeSubscription = useEffectEvent((crawlId?: string) => {
		const subscription = subscriptionRef.current;
		if (!subscription || (crawlId !== undefined && subscription.crawlId !== crawlId)) return;
		subscriptionRef.current = null;
		subscription.controller.abort();
		subscription.stream.close();
		setConnection("disconnected");
	});

	// A stop response may advance the sequence past the final event before SSE delivers it.
	useEffect(() => {
		if (activeCrawlId && !isActiveRunPhase(runPhase)) closeSubscription(activeCrawlId);
	}, [activeCrawlId, runPhase]);

	const cancelDurableSync = useEffectEvent(() => {
		durableSyncRef.current?.controller.abort();
		durableSyncRef.current = null;
	});

	const synchronizeDurableSnapshot = useEffectEvent(async (crawlId: string) => {
		const lifetimeSignal = getLifetimeSignal();
		if (lifetimeSignal.aborted || readState().activeCrawlId !== crawlId) return;
		const current = durableSyncRef.current;
		if (current?.crawlId === crawlId) {
			current.queued = true;
			return;
		}
		cancelDurableSync();
		const job = { crawlId, controller: new AbortController(), queued: false };
		durableSyncRef.current = job;
		const signal = AbortSignal.any([lifetimeSignal, job.controller.signal]);
		const isCurrent = () =>
			!signal.aborted && durableSyncRef.current === job && readState().activeCrawlId === crawlId;
		try {
			do {
				job.queued = false;
				const result = await getCrawlRecoverySnapshot(crawlId, signal);
				if (!isCurrent()) return;
				if (!result.ok && result.status === 404) {
					// The server has no such crawl anymore. That is final, so nothing asks again.
					dispatch({ type: "crawlMissing", crawlId, reason: result.error });
					setRetryCrawlId(null);
					onRecoveryError(`Could not refresh stored crawl state: ${result.error}`);
					return;
				}
				if (!result.ok) {
					if (durableSyncErrorCrawlIdRef.current !== crawlId) {
						setRetryCrawlId(crawlId);
						durableSyncErrorCrawlIdRef.current = crawlId;
						onRecoveryError(`Could not refresh stored crawl state: ${result.error}`);
					}
					continue;
				}
				const { crawl } = result.data;
				dispatch({ type: "crawlRecoverySnapshotSynchronized", snapshot: result.data });
				if (crawl.eventSequence >= readState().lastSequence && !isActiveCrawlStatus(crawl.status)) {
					closeSubscription(crawlId);
					job.queued = false;
				}
				setRetryCrawlId(null);
				durableSyncErrorCrawlIdRef.current = null;
			} while (job.queued && isCurrent());
		} finally {
			if (durableSyncRef.current === job) durableSyncRef.current = null;
		}
	});

	const applyEnvelope = useEffectEvent((envelope: CrawlEventEnvelope) => {
		const { activeCrawlId, lastSequence } = readState();
		if (activeCrawlId !== envelope.crawlId || envelope.sequence <= lastSequence) return;
		// The end of a run and of its connection are shown together. An urgent update of the
		// connection alone would show a running crawl that lost it.
		startTransition(() => {
			dispatch({ type: "sseEventReceived", envelope });
			if (isSettledCrawlEventType(envelope.type)) closeSubscription(envelope.crawlId);
		});
		if (envelope.sequence > lastSequence + 1) void synchronizeDurableSnapshot(envelope.crawlId);
	});

	const connect = useEffectEvent((crawlId: string) => {
		const lifetimeSignal = getLifetimeSignal();
		if (lifetimeSignal.aborted) return;
		closeSubscription();
		cancelDurableSync();
		setRetryCrawlId(null);
		durableSyncErrorCrawlIdRef.current = null;
		setConnection("connecting");
		const subscriptionController = new AbortController();
		const isCurrent = () => !lifetimeSignal.aborted && !subscriptionController.signal.aborted;
		const stream = subscribeToCrawlEvents(crawlId, {
			onOpen: () => {
				if (!isCurrent()) return;
				setConnection("connected");
				// The server subscribes before it answers, so a snapshot read now covers every
				// event published before this stream began delivering.
				void synchronizeDurableSnapshot(crawlId);
			},
			onError: () => {
				if (!isCurrent()) return;
				setConnection("disconnected");
				void synchronizeDurableSnapshot(crawlId);
			},
			onInvalidEvent: () => {
				if (!isCurrent()) return;
				void synchronizeDurableSnapshot(crawlId);
			},
			onEvent: (event) => {
				if (isCurrent()) applyEnvelope(event);
			},
		});
		subscriptionRef.current = { crawlId, controller: subscriptionController, stream };
		void synchronizeDurableSnapshot(crawlId);
	});
	useEffect(() => {
		const crawlId = activeCrawlId;
		// Settlement closes SSE, but does not fill a delivery gap. Keep polling
		// after failed reads until durable state arrives or the selection changes.
		if (
			!crawlId ||
			(retryCrawlId !== crawlId && (connection === "connected" || !isActiveRunPhase(runPhase)))
		) {
			return;
		}

		let cancelled = false;
		let retryTimer: ReturnType<typeof setTimeout> | null = null;
		const poll = async () => {
			await synchronizeDurableSnapshot(crawlId);
			if (!cancelled) {
				retryTimer = setTimeout(() => {
					void poll();
				}, DURABLE_RECOVERY_RETRY_MS);
			}
		};

		retryTimer = setTimeout(() => {
			void poll();
		}, DURABLE_RECOVERY_RETRY_MS);

		return () => {
			cancelled = true;
			if (retryTimer) clearTimeout(retryTimer);
		};
	}, [activeCrawlId, connection, runPhase, retryCrawlId]);

	useEffect(
		() => () => {
			closeSubscription();
			cancelDurableSync();
		},
		[],
	);
	return { connect, connection };
}
