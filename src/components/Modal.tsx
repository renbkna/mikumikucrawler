import { type PointerEvent, type ReactNode, useLayoutEffect, useRef } from "react";

const PANEL_SIZE_CLASSES = {
	sm: "max-w-sm",
	md: "max-w-md",
	xl: "max-w-xl",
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
			className={`w-[calc(100%-var(--spacing)*8)] ${PANEL_SIZE_CLASSES[size]} max-h-[90dvh] m-auto overflow-y-auto p-6 bg-[#fbfcff] rounded-[18px] shadow-[0_16px_50px_rgba(105,117,170,0.14)] border border-miku-border animate-pop focus:outline-none backdrop:bg-black/20 backdrop:backdrop-blur-sm`}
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
							if (pressedOutsideRef.current && isOutside(event)) event.currentTarget.close();
						}
					: undefined
			}
		>
			{children}
		</dialog>
	);
}
