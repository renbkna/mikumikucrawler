import { memo } from "react";
import type { CrawledPage } from "../../shared/contracts/index.js";

// Each pulse is one stored page. Log scaling keeps short and long documents visible together.
const envelope = [0.18, 0.36, 0.25, 0.6, 1, 0.68, 0.44, 0.26, 0.12];
export const PageTrack = memo(function PageTrack({ pages }: { pages: readonly CrawledPage[] }) {
	return (
		<div
			className="page-track"
			role="img"
			aria-label={
				pages.length
					? "Word counts of recently stored pages, newest on the right"
					: "No stored pages"
			}
		>
			{pages
				.slice(0, 20)
				.reverse()
				.map((page) => {
					const words = page.details.wordCount;
					const amplitude =
						words === undefined ? 0.15 : Math.min(1, 0.2 + Math.log10(1 + words) / 4);
					return (
						<div
							className="pulse"
							key={page.id}
							title={
								words === undefined
									? page.url
									: `${page.url} · ${words} ${words === 1 ? "word" : "words"}`
							}
						>
							{envelope.map((point) => (
								<i key={point} style={{ height: `${Math.max(4, 100 * amplitude * point)}%` }} />
							))}
						</div>
					);
				})}
		</div>
	);
});
