import { X } from "lucide-react";
import { memo, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { TOAST_DEFAULTS } from "../constants";
import type { Toast } from "../types";

const TOAST_STYLES = {
	success: "border-emerald-600 text-emerald-900",
	error: "border-rose-500 text-rose-900",
	warning: "border-amber-600 text-amber-900",
	info: "border-miku-teal/50 text-miku-teal-deep",
} as const;

const EMOJIS = {
	success: "✧",
	error: "!",
	warning: "♪",
	info: "♥",
} as const;

interface ToastNotificationProps {
	toast: Toast;
	/** Hidden toasts stay mounted, so their countdown and exit keep their state. */
	hidden: boolean;
	/** Moves focus out of a toast the user is closing while focused on it. */
	onCloseFocused: (toastElement: HTMLElement) => void;
	onDismiss: (id: number) => void;
}

const ToastNotification = memo(function ToastNotification({
	toast,
	hidden,
	onCloseFocused,
	onDismiss,
}: ToastNotificationProps) {
	const [isLeaving, setIsLeaving] = useState(false);
	const [hasFocus, setHasFocus] = useState(false);
	const isDismissedRef = useRef(false);
	const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const elementRef = useRef<HTMLLIElement>(null);
	const { id, timeout } = toast;
	const remainingMsRef = useRef(Math.max(timeout - TOAST_DEFAULTS.EXIT_ANIMATION_MS, 0));

	/** Starts the exit animation once, then removes the toast. */
	const dismiss = useCallback(() => {
		if (isDismissedRef.current) return;
		isDismissedRef.current = true;
		setIsLeaving(true);
		dismissTimerRef.current = setTimeout(() => {
			onDismiss(id);
		}, TOAST_DEFAULTS.EXIT_ANIMATION_MS);
	}, [id, onDismiss]);

	// Hiding can drop focus without a blur event, so re-read focus from the DOM when shown again.
	useEffect(() => {
		if (!hidden) setHasFocus(elementRef.current?.contains(document.activeElement) ?? false);
	}, [hidden]);

	// The countdown pauses while the toast holds focus or is hidden, and resumes with the time left.
	const isPaused = hasFocus || hidden;
	useEffect(() => {
		if (isPaused) return undefined;
		const startedAt = Date.now();
		const timer = setTimeout(dismiss, remainingMsRef.current);
		return () => {
			clearTimeout(timer);
			remainingMsRef.current = Math.max(remainingMsRef.current - (Date.now() - startedAt), 0);
		};
	}, [dismiss, isPaused]);

	useEffect(
		() => () => {
			if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
		},
		[],
	);

	return (
		<li
			ref={elementRef}
			hidden={hidden}
			inert={isLeaving}
			onFocus={() => setHasFocus(true)}
			onBlur={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget)) setHasFocus(false);
			}}
			className={`${
				TOAST_STYLES[toast.type]
			} pointer-events-auto border bg-white px-4 py-3 rounded-xl shadow-[0_10px_30px_rgba(105,117,170,0.1)] flex items-center justify-between max-w-xs sm:max-w-md transition-all duration-300 transform ${
				isLeaving ? "translate-x-full opacity-0 scale-95" : "translate-x-0 opacity-100 scale-100"
			}`}
		>
			<div className="mr-3 text-sm font-bold leading-relaxed flex items-center gap-2">
				<span aria-hidden="true">{EMOJIS[toast.type]}</span>
				{toast.message}
			</div>
			<button
				type="button"
				onClick={() => {
					if (elementRef.current) onCloseFocused(elementRef.current);
					dismiss();
				}}
				className="hover:bg-white/10 shrink-0 p-1 rounded-full"
				aria-label="Dismiss notification"
			>
				<X className="w-4 h-4" aria-hidden="true" />
			</button>
		</li>
	);
});

/** At most this many toasts show at once; later ones wait, paused, for an earlier one to close. */
export const MAX_VISIBLE_TOASTS = 5;

const visibleStack = (toasts: readonly Toast[]) => toasts.slice(0, MAX_VISIBLE_TOASTS);

interface ToastRegionProps {
	toasts: readonly Toast[];
	/** False while a modal dialog or the launch sequence covers the page; toasts wait, paused, until it is shown. */
	visible: boolean;
	onDismiss: (id: number) => void;
	/** Takes the focus of the last toast when it cannot go back to where it came from. */
	fallback: RefObject<HTMLElement | null>;
}

/** The one place notifications appear: a named region screen-reader users can find and revisit. */
export function ToastRegion({ toasts, visible, onDismiss, fallback }: Readonly<ToastRegionProps>) {
	const returnFocusRef = useRef<HTMLElement | null>(null);
	// The ref decides what is announced; the state mirrors it for the fallback live region.
	const announcedRef = useRef(new Set<number>());
	const [announcedIds, setAnnouncedIds] = useState<ReadonlySet<number>>(announcedRef.current);
	const canNotify = typeof document.ariaNotify === "function";
	const stack = visibleStack(toasts);

	useEffect(() => {
		const current = new Set(toasts.map((toast) => toast.id));
		let changed = false;
		for (const id of announcedRef.current) {
			if (!current.has(id)) {
				announcedRef.current.delete(id);
				changed = true;
			}
		}
		if (visible) {
			for (const toast of visibleStack(toasts)) {
				if (announcedRef.current.has(toast.id)) continue;
				announcedRef.current.add(toast.id);
				document.ariaNotify?.(toast.message);
				changed = true;
			}
		}
		if (changed) setAnnouncedIds(new Set(announcedRef.current));
	}, [toasts, visible]);

	const closeFocused = useCallback(
		(toastElement: HTMLElement) => {
			const hasFocus = () => toastElement.contains(document.activeElement);
			if (!hasFocus()) return;
			// Toasts already leaving are inert; prefer the next remaining toast, then the previous one.
			const siblings = [...(toastElement.parentElement?.children ?? [])].filter(
				(element) => element === toastElement || !(element as HTMLElement).inert,
			);
			const index = siblings.indexOf(toastElement);
			const neighbour = siblings[index + 1] ?? siblings[index - 1];
			const next = neighbour?.querySelector("button") ?? returnFocusRef.current;
			next?.focus();
			// It came from no element, or from one that has gone or is disabled by now.
			if (hasFocus()) fallback.current?.focus({ preventScroll: true });
		},
		[fallback],
	);

	return (
		<section
			aria-label="Notifications"
			className="notifications fixed bottom-4 right-4 left-4 sm:left-auto z-50 pointer-events-none"
			onFocus={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget)) {
					returnFocusRef.current =
						event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null;
				}
			}}
		>
			<ul className="space-y-2">
				{stack.map((toast) => (
					<ToastNotification
						key={toast.id}
						toast={toast}
						hidden={!visible}
						onCloseFocused={closeFocused}
						onDismiss={onDismiss}
					/>
				))}
			</ul>
			{/* Present from page load and only ever appended to, so each toast is announced once
			    where ariaNotify() is missing. */}
			{!canNotify && (
				<ul aria-live="polite" className="sr-only">
					{toasts
						.filter((toast) => announcedIds.has(toast.id))
						.map((toast) => (
							<li key={toast.id}>{toast.message}</li>
						))}
				</ul>
			)}
		</section>
	);
}
