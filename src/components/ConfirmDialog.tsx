import { TriangleAlert } from "lucide-react";
import { useId } from "react";
import { Modal } from "./Modal";

const CONFIRM_VALUE = "confirm";

interface ConfirmDialogProps {
	title: string;
	message: string;
	confirmLabel: string;
	onConfirm: () => void;
	onCancel: () => void;
}

/** Asks before a destructive action; any dismissal other than the confirm button cancels. */
export function ConfirmDialog({
	title,
	message,
	confirmLabel,
	onConfirm,
	onCancel,
}: Readonly<ConfirmDialogProps>) {
	const titleId = useId();
	const messageId = useId();
	return (
		<Modal
			labelledBy={titleId}
			describedBy={messageId}
			size="sm"
			onClose={(returnValue) => (returnValue === CONFIRM_VALUE ? onConfirm() : onCancel())}
		>
			<h2 id={titleId} className="mb-3 text-xl font-bold text-rose-500 flex items-center gap-2">
				<TriangleAlert size={18} aria-hidden="true" />
				{title}
			</h2>
			<p id={messageId} className="text-sm text-miku-text font-medium break-words">
				{message}
			</p>
			<form method="dialog" className="flex justify-end gap-3 mt-6">
				{/* Cancel is the first focusable element, so showModal() focuses the safe action. */}
				<button
					type="submit"
					value="cancel"
					className="px-5 py-2.5 text-miku-text/70 font-bold hover:bg-miku-pink/10 rounded-xl transition-colors"
				>
					Cancel
				</button>
				<button
					type="submit"
					value={CONFIRM_VALUE}
					className="px-5 py-2.5 text-white font-bold bg-rose-500 hover:bg-rose-600 rounded-xl shadow-sm transition-colors"
				>
					{confirmLabel}
				</button>
			</form>
		</Modal>
	);
}
