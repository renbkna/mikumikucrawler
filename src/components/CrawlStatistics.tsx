import { memo } from "react";
import type { CrawlCounters, CrawledPage, QueueStats } from "../../shared/contracts/index.js";
import { PageTrack } from "./PageTrack";
import { Sticker } from "./Sticker";

export const CrawlStatistics = memo(function CrawlStatistics({
	pages,
	stats,
	queueStats,
	live,
}: {
	pages: readonly CrawledPage[];
	live: boolean;
	stats: CrawlCounters;
	queueStats: QueueStats | null;
}) {
	const elapsed = queueStats?.elapsedTime;
	const successRate = stats.pagesScanned
		? `${((100 * stats.successCount) / stats.pagesScanned).toFixed(1)}%`
		: "—";
	const metrics = [
		["Scanned", "inspect", stats.pagesScanned],
		["Links", "links", stats.linksFound.toLocaleString()],
		[
			"Data",
			"save",
			`${stats.totalDataKb.toLocaleString(undefined, { maximumFractionDigits: 1 })} KB`,
		],
		...(live
			? ([
					["Active", "activity", queueStats?.activeRequests ?? "—"],
					["Queued", "pages", queueStats?.queueLength ?? "—"],
					["Pages / s", "clock", queueStats?.pagesPerSecond.toFixed(1) ?? "—"],
				] as const)
			: ([
					["Successful", "pages", stats.successCount],
					["Media", "media", stats.mediaFiles],
					["Success rate", "stats", successRate],
				] as const)),
	] as const;
	return (
		<>
			<dl className="metrics">
				{metrics.map(([name, icon, value]) => (
					<div key={name}>
						<dt>
							<Sticker name={icon} size={19} />
							{name}
						</dt>
						<dd>{value}</dd>
					</div>
				))}
			</dl>
			<PageTrack pages={pages} />
			<div className="breakdown">
				{live && <span>{stats.successCount} successful</span>}
				<span>{stats.failureCount} failed</span>
				<span>{stats.skippedCount} skipped</span>
				{live && (
					<>
						<span>{stats.mediaFiles} media</span>
						<span>{successRate} success rate</span>
					</>
				)}
				<span>
					{elapsed === undefined
						? "—"
						: `${Math.floor(elapsed / 60)}m ${Math.floor(elapsed % 60)}s`}{" "}
					elapsed
				</span>
			</div>
		</>
	);
});
