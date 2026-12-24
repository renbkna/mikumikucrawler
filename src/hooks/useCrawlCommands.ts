import { useCallback, useEffect, useRef, useState } from "react";
import { getCrawlRecoverySnapshot } from "../api/crawls";
import { getApiErrorMessage } from "../api/errors";
import { onCrawlMissing } from "../api/missingCrawls";
import type { ApiResult } from "../api/result";
import type { Toast } from "../types";
import { type CrawlControllerAction, crawlControllerReducer } from "./crawlControllerReducer";
import {
	type CommandKind,
	type CrawlControllerState,
	createInitialCrawlControllerState,
} from "./crawlControllerState";

const COMMAND_BUSY_MESSAGE = "Another command is already running";

/** A command's settled result, or null when the controller lifetime or a superseding command abandoned it. */
export type CommandOutcome<T> = ApiResult<T> | null;

interface CommandSpec<T> {
	request(signal: AbortSignal): Promise<ApiResult<T>>;
	/** Applies accepted data before the command is marked successful. */
	onSuccess?(data: T): void;
}

export interface UseCrawlControllerOptions {
	addToast: (type: Toast["type"], message: string, timeout?: number) => void;
}

function useControllerState({ addToast }: UseCrawlControllerOptions) {
	const [state, setState] = useState<CrawlControllerState>(createInitialCrawlControllerState);
	// dispatch is the only writer of controller state, so it keeps this ref current.
	const stateRef = useRef(state);

	const dispatch = useCallback(
		(action: CrawlControllerAction) => {
			const previous = stateRef.current;
			const transition = crawlControllerReducer(previous, action);
			stateRef.current = transition.state;
			setState(transition.state);
			for (const effect of transition.effects) {
				if (effect.type === "toast") {
					addToast(effect.level, effect.message, effect.timeout);
				}
			}
			return transition.state !== previous;
		},
		[addToast],
	);
	useEffect(
		() => onCrawlMissing((crawlId, reason) => dispatch({ type: "crawlMissing", crawlId, reason })),
		[dispatch],
	);

	return { state, stateRef, dispatch };
}

export function useCrawlCommands({ addToast }: UseCrawlControllerOptions) {
	const { state, stateRef, dispatch } = useControllerState({ addToast });
	const controllerLifetimeRef = useRef<AbortController | null>(null);
	const commandAbortRef = useRef<AbortController | null>(null);
	const getControllerLifetimeSignal = useCallback(() => {
		return (
			controllerLifetimeRef.current?.signal ??
			AbortSignal.abort(new Error("Crawl controller is not active"))
		);
	}, []);
	useEffect(() => {
		const controller = new AbortController();
		controllerLifetimeRef.current = controller;
		return () => {
			controller.abort();
			commandAbortRef.current?.abort();
		};
	}, []);
	/** Sole owner of command admission, cancellation, reconciliation and completion. */
	const executeCommand = useCallback(
		async <T>(kind: CommandKind, spec: CommandSpec<T>): Promise<CommandOutcome<T>> => {
			const lifetime = getControllerLifetimeSignal();
			if (lifetime.aborted) return null;
			if (!dispatch({ type: "commandStarted", kind })) {
				addToast("warning", COMMAND_BUSY_MESSAGE);
				return { ok: false, error: COMMAND_BUSY_MESSAGE };
			}
			// A settled stream can admit a new command while the old request is still reconciling.
			commandAbortRef.current?.abort();
			const commandController = new AbortController();
			commandAbortRef.current = commandController;
			const signal = AbortSignal.any([lifetime, commandController.signal]);
			if (signal.aborted) return null;
			const stopId =
				kind === "stop" || kind === "forceStop" ? stateRef.current.activeCrawlId : null;
			// A throw is a bug in the command. It must still release the pending command.
			try {
				const result = await spec.request(signal);
				if (signal.aborted) return null;
				if (result.ok) {
					spec.onSuccess?.(result.data);
					dispatch({ type: "commandSucceeded", kind });
					return result;
				}
				// The original failure stands unless this snapshot proves that the stop was accepted.
				const recovery = stopId ? await getCrawlRecoverySnapshot(stopId, signal) : undefined;
				if (signal.aborted) return null;
				dispatch({
					type: "commandFailed",
					kind,
					error: result.error,
					...(recovery?.ok ? { recoveredSnapshot: recovery.data } : {}),
				});
				return result;
			} catch (error) {
				if (signal.aborted) return null;
				const message = getApiErrorMessage(error);
				dispatch({ type: "commandFailed", kind, error: message });
				return { ok: false, error: message };
			}
		},
		[dispatch, addToast, getControllerLifetimeSignal, stateRef],
	);

	return {
		state,
		stateRef,
		dispatch,
		executeCommand,
		getControllerLifetimeSignal,
	};
}
