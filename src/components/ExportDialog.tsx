import type { CrawlExportFormat } from "../../shared/contracts/index.js";
import { Modal } from "./Modal";
import { Sticker } from "./Sticker";

const formats = [
	["json", "JSON Format", "code", "Includes page content when saved."],
	["csv", "CSV Format", "pages", "Page metadata for spreadsheets."],
] as const;

interface ExportDialogProps {
	onClose: () => void;
	onExport: (format: CrawlExportFormat) => void;
}

export function ExportDialog({ onClose, onExport }: Readonly<ExportDialogProps>) {
	return (
		<Modal
			labelledBy="export-dialog-title"
			size="md"
			onClose={(value) => {
				if (value === "json" || value === "csv") onExport(value);
				onClose();
			}}
		>
			<h2 id="export-dialog-title" className="dialog-heading">
				<Sticker name="record" size={26} />
				Export Crawled Data
			</h2>

			<form method="dialog" className="export-choices">
				{formats.map(([format, name, icon, hint]) => (
					<button
						key={format}
						type="submit"
						className="export-choice"
						value={format}
						aria-labelledby={`${format}-title`}
						aria-describedby={`${format}-description`}
					>
						<Sticker name={icon} size={32} />
						<span>
							<b id={`${format}-title`}>{name}</b>
							<small id={`${format}-description`}>{hint}</small>
						</span>
						<Sticker name="download" size={21} />
					</button>
				))}
				<button className="dialog-cancel" type="submit">
					Cancel
				</button>
			</form>
		</Modal>
	);
}
