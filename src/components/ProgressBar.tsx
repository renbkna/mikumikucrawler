import { Activity, AlertCircle, Check, Heart, Pause } from "lucide-react";
import { memo } from "react";
import type { CrawlCounters } from "../../shared/contracts/index.js";
import {
	type ConnectionState,
	completedCrawlNotice,
	isActiveRunPhase,
	isTerminalRunPhase,
	type RunPhase,
} from "../hooks/crawlControllerState";

interface ProgressBarProps {
	stored: number;
	connection?: ConnectionState;
	limit: number;
	progress: number;
	runPhase: RunPhase;
	stats: CrawlCounters;
}

const outcomeMessageByPhase: Partial<Record<RunPhase, string>> = {
	failed: "Crawl failed before completion",
	stopped: "Crawl was stopped",
	paused: "Crawl is paused",
	interrupted: "Crawl was interrupted",
};

export const ProgressBar = memo(function ProgressBar({
	progress,
	connection,
	runPhase,
	stats,
	stored,
	limit,
}: ProgressBarProps) {
	const notice = runPhase === "completed" ? completedCrawlNotice(stats) : null;
	const terminal = isTerminalRunPhase(runPhase);
	const active = isActiveRunPhase(runPhase);
	const Icon = active
		? Activity
		: notice?.level === "success"
			? Check
			: runPhase === "paused"
				? Pause
				: AlertCircle;
	const slots = Math.min(limit, 20);
	const saved = `${stored} ${stored === 1 ? "page" : "pages"} saved`;
	return (
		<>
			<div className="capacity">
				<div className="capacity-label" aria-hidden="true">
					<div className="page-total">
						<b>{stored}</b>
						<span>/{limit}</span>
					</div>
					<span>Pages saved</span>
				</div>
				<div className="hearts" role="img" aria-label={`${saved}, limit ${limit}`}>
					{Array.from({ length: slots }, (_, index) => index + 1).map((heart) => {
						const slot = heart - 1;
						const fill = Math.min(1, Math.max(0, (stored / limit) * slots - slot));
						return (
							<span key={heart}>
								<Heart aria-hidden="true" />
								{fill > 0 && (
									<Heart
										aria-hidden="true"
										fill="currentColor"
										style={{ clipPath: `inset(0 ${100 * (1 - fill)}% 0 0)` }}
									/>
								)}
							</span>
						);
					})}
				</div>
			</div>
			<div className="progress-row">
				<span
					className="run-status"
					aria-live="polite"
					data-level={notice?.level ?? (runPhase === "failed" ? "error" : undefined)}
				>
					<Icon size={15} strokeWidth={3} aria-hidden="true" />
					{notice?.label ??
						(active
							? runPhase.charAt(0).toUpperCase() + runPhase.slice(1)
							: outcomeMessageByPhase[runPhase])}
				</span>
				{active && connection && (
					<span className="connection" data-state={connection}>
						{connection}
					</span>
				)}
				{terminal ? (
					<span className="summary-scan">
						{stats.pagesScanned} scanned · {stats.linksFound.toLocaleString()}{" "}
						{stats.linksFound === 1 ? "link" : "links"} found
					</span>
				) : (
					<>
						<progress value={progress} max={100} aria-label="Crawl progress" />
						<b>{progress.toFixed(0)}%</b>
					</>
				)}
			</div>
		</>
	);
});
