import { X } from "lucide-react";
import { type CSSProperties, useState } from "react";
import type { CrawlOptions } from "../../shared/contracts/index.js";
import { CRAWL_OPTION_BOUNDS } from "../../shared/crawl.js";
import { Modal } from "./Modal";
import { Sticker } from "./Sticker";

const switchIcon = {
	followExternalLinks: "web",
	countMedia: "media",
	dynamic: "code",
	respectRobots: "robot",
	contentOnly: "pages",
} as const;

/** What this dialog edits. The address belongs to the launch form. */
type CrawlSettings = Omit<CrawlOptions, "target">;

interface ConfigurationViewProps {
	onClose: () => void;
	options: CrawlOptions;
	onSave: (settings: CrawlSettings) => void;
	editingNextRun?: boolean;
}

function formatCrawlDelay(milliseconds: number): string {
	return milliseconds >= 1000 ? `${milliseconds / 1000}s` : `${milliseconds}ms`;
}

const limits = [
	{ option: "maxPages", id: "config-max-pages", label: "Max pages", hint: "Across all domains" },
	{
		option: "maxPagesPerDomain",
		id: "config-max-pages-domain",
		label: "Per domain",
		hint: "0 means unlimited",
	},
	{
		option: "maxConcurrentRequests",
		id: "config-max-concurrent",
		label: "Parallel jobs",
		hint: "Pages at once",
	},
	{
		option: "retryLimit",
		id: "config-retry-limit",
		label: "Retry limit",
		hint: "Per failed request",
	},
] as const;

export function ConfigurationView({
	onClose,
	options: { target: _, ...settings },
	onSave,
	editingNextRun = false,
}: Readonly<ConfigurationViewProps>) {
	const [draftOptions, setDraftOptions] = useState<CrawlSettings>(settings);

	const updateOptions = (patch: Partial<CrawlSettings>) => {
		setDraftOptions((current) => ({ ...current, ...patch }));
	};
	const rangeProps = (key: "crawlDelay" | "crawlDepth") => {
		const { min, max } = CRAWL_OPTION_BOUNDS[key];
		return {
			...CRAWL_OPTION_BOUNDS[key],
			value: draftOptions[key],
			style: { "--level": `${(100 * (draftOptions[key] - min)) / (max - min)}%` } as CSSProperties,
			onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
				updateOptions({ [key]: event.currentTarget.valueAsNumber }),
		};
	};
	function toggle(id: keyof typeof switchIcon, label: string, hint: string) {
		return (
			<label htmlFor={id}>
				<span id={`${id}-label`}>
					<Sticker name={switchIcon[id]} size={21} />
					{label}
				</span>
				<input
					type="checkbox"
					aria-labelledby={`${id}-label`}
					id={id}
					checked={draftOptions[id]}
					aria-describedby={`${id}-hint`}
					onChange={(event) => updateOptions({ [id]: event.target.checked })}
				/>
				<span id={`${id}-hint`}>{hint}</span>
			</label>
		);
	}
	const depthLabel = `${draftOptions.crawlDepth} ${draftOptions.crawlDepth === 1 ? "hop" : "hops"}`;
	const delayLabel = formatCrawlDelay(draftOptions.crawlDelay);
	return (
		<Modal
			labelledBy="config-dialog-title"
			size="wide"
			onClose={(value) => {
				if (value === "save") onSave(draftOptions);
				onClose();
			}}
		>
			<div className="settings">
				<header className="settings-banner">
					<h2 id="config-dialog-title">
						Crawl <em>settings</em>
						<b>!</b>
					</h2>
					<button
						type="submit"
						form="settings-actions"
						className="icon-btn"
						aria-label="Close settings"
					>
						<X strokeWidth={3} size={20} />
					</button>
				</header>
				<form id="settings-fields" method="dialog" className="settings-body">
					<div className="settings-fields">
						<div className="settings-switches">
							{toggle(
								"followExternalLinks",
								"Follow external links",
								"Allow navigation to other origins, including subdomains.",
							)}
							{toggle("countMedia", "Count media", "Count unique images, videos and audio.")}
						</div>
						<div className="settings-range">
							<label htmlFor="config-crawl-depth">
								<span>
									<Sticker name="depth" size={22} /> Crawl depth
								</span>{" "}
								<b aria-hidden="true">{depthLabel}</b>
							</label>
							<input
								id="config-crawl-depth"
								type="range"
								aria-valuetext={depthLabel}
								{...rangeProps("crawlDepth")}
							/>
							{draftOptions.crawlDepth === CRAWL_OPTION_BOUNDS.crawlDepth.max ? (
								<p className="depth-warning">
									<Sticker name="alert" size={18} />
									Deep crawls may take a while.
								</p>
							) : (
								<p>How far to follow links from the start page.</p>
							)}
						</div>
						<div className="settings-limits">
							{limits.map(({ option, id, label, hint }) => (
								<div key={option}>
									<label htmlFor={id}>{label}</label>
									<input
										type="number"
										id={id}
										required
										defaultValue={settings[option]}
										{...CRAWL_OPTION_BOUNDS[option]}
										onChange={({ currentTarget }) => {
											if (currentTarget.validity.valid)
												updateOptions({ [option]: currentTarget.valueAsNumber });
										}}
										aria-describedby={`${id}-hint`}
									/>
									<p id={`${id}-hint`}>{hint}</p>
								</div>
							))}
						</div>
					</div>
					<div className="settings-fields">
						<div className="settings-range">
							<label htmlFor="config-crawl-delay">
								<span>
									<Sticker name="clock" size={22} /> Page delay
								</span>{" "}
								<b aria-hidden="true">{delayLabel}</b>
							</label>
							<input
								type="range"
								id="config-crawl-delay"
								aria-valuetext={delayLabel}
								{...rangeProps("crawlDelay")}
							/>
							<p>Time between page requests on the same host.</p>
						</div>
						<div className="settings-switches">
							{toggle("dynamic", "Render JavaScript", "Load dynamic pages in a browser.")}
							{toggle("respectRobots", "Respect robots.txt", "Follow each site’s crawl rules.")}
							{toggle(
								"contentOnly",
								"Skip original source",
								"Keep extracted text for search, including JSON values.",
							)}
						</div>
					</div>
				</form>
				<form id="settings-actions" className="settings-actions" method="dialog">
					{editingNextRun && <p>Changes apply to your next crawl.</p>}
					<button type="submit" className="secondary">
						Cancel
					</button>
					<button type="submit" form="settings-fields" className="primary" value="save">
						<Sticker name="save" size={22} /> Save settings
					</button>
				</form>
			</div>
		</Modal>
	);
}
