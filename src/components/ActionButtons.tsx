import { Sticker } from "./Sticker";

interface ActionButtonsProps {
	storedPageCount: number;
	onExport: () => void;
	showDetails: boolean;
	setShowDetails: (show: boolean) => void;
}

export function ActionButtons({
	storedPageCount,
	onExport,
	showDetails,
	setShowDetails,
}: ActionButtonsProps) {
	return (
		<div className="actions">
			<button
				type="button"
				className="secondary"
				aria-expanded={showDetails}
				onClick={() => setShowDetails(!showDetails)}
			>
				<Sticker name="stats" size={21} />
				{showDetails ? "Hide stats" : "Show stats"}
			</button>
			<button type="button" className="primary" disabled={!storedPageCount} onClick={onExport}>
				<Sticker name="download" size={21} />
				Export{storedPageCount > 0 && <span>{storedPageCount}</span>}
			</button>
		</div>
	);
}
