import { X } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { TOAST_DEFAULTS } from "../constants";
import type { Toast } from "../types";

const TOAST_STYLES = {
	success: "bg-emerald-50/95 border border-emerald-200 text-emerald-700",
	error: "bg-rose-50/95 border border-rose-200 text-rose-700",
	warning: "bg-amber-50/95 border border-amber-200 text-amber-700",
	info: "bg-white/95 border border-miku-teal/30 text-miku-teal-dark",
} as const;

const BUTTON_STYLES = {
	success: "text-emerald-500 hover:text-emerald-700 hover:bg-emerald-100",
	error: "text-rose-500 hover:text-rose-700 hover:bg-rose-100",
	warning: "text-amber-500 hover:text-amber-700 hover:bg-amber-100",
	info: "text-miku-teal hover:text-miku-accent hover:bg-miku-teal/10",
} as const;

const EMOJIS = {
	success: "✧",
	error: "!",
	warning: "♪",
	info: "♥",
} as const;

interface ToastNotificationProps {
	toast: Toast;
	/** Moves focus out of a toast the user is closing while focused on it. */
	onCloseFocused: (toastElement: HTMLElement) => void;
	onDismiss: (id: number) => void;
}

const ToastNotification = memo(function ToastNotification({
	toast,
	onCloseFocused,
	onDismiss,
}: ToastNotificationProps) {
	const [isLeaving, setIsLeaving] = useState(false);
	const [hasFocus, setHasFocus] = useState(false);
	const isDismissedRef = useRef(false);
	const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const elementRef = useRef<HTMLLIElement>(null);
	const { id, timeout } = toast;

	/** Starts the exit animation once, then removes the toast. */
	const dismiss = useCallback(() => {
		if (isDismissedRef.current) return;
		isDismissedRef.current = true;
		setIsLeaving(true);
		dismissTimerRef.current = setTimeout(() => {
			onDismiss(id);
		}, TOAST_DEFAULTS.EXIT_ANIMATION_MS);
	}, [id, onDismiss]);

	// The countdown restarts after focus leaves, so a toast never closes under the user's focus.
	useEffect(() => {
		if (hasFocus) return undefined;
		const timer = setTimeout(dismiss, Math.max(timeout - TOAST_DEFAULTS.EXIT_ANIMATION_MS, 0));
		return () => clearTimeout(timer);
	}, [dismiss, hasFocus, timeout]);

	useEffect(
		() => () => {
			if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
		},
		[],
	);

	return (
		<li
			ref={elementRef}
			inert={isLeaving}
			onFocus={() => setHasFocus(true)}
			onBlur={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget)) setHasFocus(false);
			}}
			className={`${
				TOAST_STYLES[toast.type]
			} px-4 py-3 rounded-xl shadow-[0_10px_30px_rgba(105,117,170,0.1)] flex items-center justify-between max-w-xs sm:max-w-md transition-all duration-300 transform ${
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
				className={`${
					BUTTON_STYLES[toast.type]
				} transition-colors duration-200 flex-shrink-0 p-1 rounded-full`}
				aria-label="Dismiss notification"
			>
				<X className="w-4 h-4" aria-hidden="true" />
			</button>
		</li>
	);
});

interface ToastRegionProps {
	toasts: readonly Toast[];
	/** False while a modal dialog or the blackout covers the page; toasts wait until it is shown. */
	visible: boolean;
	onDismiss: (id: number) => void;
}

/** The one place notifications appear: a named region screen-reader users can find and revisit. */
export function ToastRegion({ toasts, visible, onDismiss }: Readonly<ToastRegionProps>) {
	const returnFocusRef = useRef<HTMLElement | null>(null);
	const announcedRef = useRef(new Set<number>());
	const shownToasts = visible ? toasts : [];
	const canNotify = typeof document.ariaNotify === "function";

	useEffect(() => {
		const current = new Set(toasts.map((toast) => toast.id));
		for (const id of announcedRef.current) if (!current.has(id)) announcedRef.current.delete(id);
		for (const toast of shownToasts) {
			if (announcedRef.current.has(toast.id)) continue;
			announcedRef.current.add(toast.id);
			document.ariaNotify?.(toast.message);
		}
	}, [shownToasts, toasts]);

	const closeFocused = useCallback((toastElement: HTMLElement) => {
		if (!toastElement.contains(document.activeElement)) return;
		// Toasts already leaving are inert; prefer the next remaining toast, then the previous one.
		const siblings = [...(toastElement.parentElement?.children ?? [])].filter(
			(element) => element === toastElement || !(element as HTMLElement).inert,
		);
		const index = siblings.indexOf(toastElement);
		const neighbour = siblings[index + 1] ?? siblings[index - 1];
		const next = neighbour?.querySelector("button") ?? returnFocusRef.current;
		next?.focus();
	}, []);

	return (
		<section
			aria-label="Notifications"
			className="fixed top-4 right-4 z-50"
			onFocus={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget)) {
					returnFocusRef.current =
						event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null;
				}
			}}
		>
			<ul className="space-y-2">
				{shownToasts.map((toast) => (
					<ToastNotification
						key={toast.id}
						toast={toast}
						onCloseFocused={closeFocused}
						onDismiss={onDismiss}
					/>
				))}
			</ul>
			{/* Present from page load, so additions are announced where ariaNotify() is missing. */}
			{!canNotify && (
				<ul aria-live="polite" className="sr-only">
					{shownToasts.map((toast) => (
						<li key={toast.id}>{toast.message}</li>
					))}
				</ul>
			)}
		</section>
	);
}
