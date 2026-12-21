import { type PointerEvent, type ReactNode, useLayoutEffect, useRef } from "react";

const PANEL_SIZE_CLASSES = {
	sm: "max-w-sm p-6",
	md: "max-w-md p-6",
	xl: "max-w-xl p-6",
	wide: "max-w-4xl",
} as const;

interface ModalProps {
	labelledBy: string;
	describedBy?: string;
	size: keyof typeof PANEL_SIZE_CLASSES;
	/** Receives the dialog's `returnValue`: the value of the `<form method="dialog">` button used, or "". */
	onClose: (returnValue: string) => void;
	children: ReactNode;
}

/** True for a pointer outside this dialog's box; events from a nested dialog belong to that dialog. */
function isOutside(event: PointerEvent<HTMLDialogElement>): boolean {
	if (
		!(event.target instanceof Element) ||
		event.target.closest("dialog") !== event.currentTarget
	) {
		return false;
	}
	const bounds = event.currentTarget.getBoundingClientRect();
	return (
		event.clientX < bounds.left ||
		event.clientX > bounds.right ||
		event.clientY < bounds.top ||
		event.clientY > bounds.bottom
	);
}

// Keep the dialog modal through the exit, including Escape and backdrop clicks.
function dismiss(dialog: HTMLDialogElement, value = "") {
	if (dialog.inert) return;
	dialog.inert = true;
	const finish = () => dialog.close(value);
	if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
		finish();
		return;
	}
	const animations = dialog.getAnimations();
	if (animations.length === 0) finish();
	else void Promise.allSettled(animations.map((animation) => animation.finished)).then(finish);
}

/** A modal dialog that is open for as long as it is mounted. */
export function Modal({ labelledBy, describedBy, size, onClose, children }: Readonly<ModalProps>) {
	const dialogRef = useRef<HTMLDialogElement>(null);
	const pressedOutsideRef = useRef(false);

	useLayoutEffect(() => {
		const dialog = dialogRef.current;
		if (dialog && !dialog.open) dialog.showModal();
	}, []);

	// Browsers without `closedby` (Safari) still close on Esc; this adds the click outside there.
	// Pointer position, not event.target: the dialog is also the target of clicks on its padding.
	const needsClickOutside = !("closedBy" in HTMLDialogElement.prototype);

	return (
		<dialog
			ref={dialogRef}
			closedby="any"
			aria-labelledby={labelledBy}
			aria-describedby={describedBy}
			className={`w-[calc(100%-var(--spacing)*8)] ${PANEL_SIZE_CLASSES[size]} max-h-[90dvh] m-auto overflow-y-auto bg-[var(--kawaii-bg)] text-miku-text rounded-[18px] shadow-[5px_6px_0_var(--miku-text)] border-[3px] border-miku-text popup focus:outline-none backdrop:bg-black/65 backdrop:backdrop-blur-sm`}
			onCancel={(event) => {
				if (event.target !== event.currentTarget) return;
				event.preventDefault();
				dismiss(event.currentTarget);
			}}
			onSubmit={(event) => {
				const form = event.target;
				if (
					!(form instanceof HTMLFormElement) ||
					form.method !== "dialog" ||
					form.closest("dialog") !== event.currentTarget
				)
					return;
				event.preventDefault();
				const submitter =
					event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
				dismiss(event.currentTarget, submitter instanceof HTMLButtonElement ? submitter.value : "");
			}}
			onClose={(event) => {
				// React propagates close through the component tree; ignore nested dialogs.
				if (event.target === event.currentTarget) onClose(event.currentTarget.returnValue);
			}}
			onPointerDown={
				needsClickOutside
					? (event) => {
							pressedOutsideRef.current = isOutside(event);
						}
					: undefined
			}
			onPointerUp={
				needsClickOutside
					? (event) => {
							if (pressedOutsideRef.current && isOutside(event)) dismiss(event.currentTarget);
						}
					: undefined
			}
		>
			{children}
		</dialog>
	);
}
