import { type FormEvent, useState } from "react";
import { normalizeCanonicalHttpUrl } from "../../shared/url";
import { Sticker } from "./Sticker";

interface CrawlerFormProps {
	target: string;
	setTarget: (target: string) => void;
	canStart: boolean;
	onStart: (quick: boolean) => void;
	onConfigure: () => void;
}

export function CrawlerForm({
	target,
	setTarget,
	canStart,
	onStart,
	onConfigure,
}: CrawlerFormProps) {
	const [committed, setCommitted] = useState(false);
	const validation = target ? normalizeCanonicalHttpUrl(target) : null;
	const error = validation && "error" in validation ? validation.error : null;
	const empty = !target.trim();
	const launch = (quick: boolean) => {
		setCommitted(true);
		if (canStart && validation && "url" in validation) onStart(quick);
	};
	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		launch(false);
	}
	return (
		<form
			onSubmit={submit}
			className="launch-form"
			data-ready={Boolean(validation && "url" in validation && canStart)}
		>
			<label htmlFor="target-url" className="sr-only">
				Target URL
			</label>
			<div className="target-field">
				<Sticker name="web" size={30} />
				<input
					id="target-url"
					type="text"
					inputMode="url"
					autoCapitalize="none"
					spellCheck={false}
					autoComplete="url"
					placeholder="Enter a website URL"
					value={target}
					readOnly={!canStart}
					onChange={(event) => setTarget(event.target.value)}
					onBlur={() => setCommitted(true)}
					aria-invalid={committed && error ? true : undefined}
					aria-describedby={committed && error ? "target-url-error" : undefined}
				/>
				<button
					type="button"
					className="config-trigger"
					aria-label="Open Configuration"
					title="Crawl settings"
					onClick={onConfigure}
				>
					<Sticker name="gear" size={26} />
				</button>
			</div>
			{committed && error && (
				<p role="alert" id="target-url-error">
					Error: {error}
				</p>
			)}
			<div className="launch-actions">
				{/* A launch under way must not take the focus from the button that started it. */}
				<button className="primary" type="submit" disabled={empty} aria-disabled={!canStart}>
					<Sticker name="beam" size={38} /> Miku Miku Beam!
				</button>
				<button
					type="button"
					className="secondary"
					disabled={empty}
					aria-disabled={!canStart}
					aria-label="Quick launch without animation or audio"
					title="Skip animation and audio"
					onClick={() => launch(true)}
				>
					Quick launch <Sticker name="quick" size={29} />
				</button>
			</div>
		</form>
	);
}
