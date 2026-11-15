import {
	AlertCircle,
	AlertTriangle,
	CheckCircle2,
	Copy,
	Filter,
	Info,
	Trash2,
	X,
} from "lucide-react";
import { memo, type ReactNode, useMemo, useState } from "react";
import type { ControllerLog } from "../hooks/crawlControllerState";

const LOG_LEVELS = {
	info: {
		icon: Info,
		color: "text-miku-teal",
		labelColor: "text-miku-teal-ink",
		bgColor: "bg-miku-teal/10",
		borderColor: "border-miku-teal/30",
		label: "INFO",
		filterLabel: "Info",
	},
	error: {
		icon: AlertCircle,
		color: "text-rose-500",
		labelColor: "text-rose-700",
		bgColor: "bg-rose-500/10",
		borderColor: "border-rose-500/30",
		label: "ERROR",
		filterLabel: "Error",
	},
	warn: {
		icon: AlertTriangle,
		color: "text-amber-500",
		labelColor: "text-amber-700",
		bgColor: "bg-amber-500/10",
		borderColor: "border-amber-500/30",
		label: "WARN",
		filterLabel: "Warn",
	},
	success: {
		icon: CheckCircle2,
		color: "text-emerald-500",
		labelColor: "text-emerald-700",
		bgColor: "bg-emerald-500/10",
		borderColor: "border-emerald-500/30",
		label: "SUCCESS",
		filterLabel: "Success",
	},
} as const satisfies Record<ControllerLog["level"], object>;

type LogLevel = ControllerLog["level"];

const LOG_LEVEL_ORDER = Object.keys(LOG_LEVELS) as LogLevel[];

function countLogLevels(logs: readonly ControllerLog[]): Record<LogLevel, number> {
	const counts = Object.fromEntries(LOG_LEVEL_ORDER.map((level) => [level, 0])) as Record<
		LogLevel,
		number
	>;
	for (const log of logs) counts[log.level] += 1;
	return counts;
}

function highlightUrls(text: string): ReactNode {
	const parts: ReactNode[] = [];
	let offset = 0;
	for (const match of text.matchAll(/https?:\/\/[^\s]+/g)) {
		if (match.index > offset) {
			parts.push(<span key={`text-${offset}`}>{text.slice(offset, match.index)}</span>);
		}
		const url = match[0];
		parts.push(
			<span
				key={`url-${match.index}`}
				className="text-miku-pink-ink font-medium underline decoration-dotted hover:decoration-solid cursor-pointer"
				title={url}
			>
				{url.length > 50 ? `${url.substring(0, 50)}...` : url}
			</span>,
		);
		offset = match.index + url.length;
	}
	if (offset < text.length) parts.push(<span key={`text-${offset}`}>{text.slice(offset)}</span>);
	return parts.length > 0 ? parts : text;
}

function getLogCategory(message: string): string {
	const lowerMessage = message.toLowerCase();
	if (lowerMessage.includes("fetch")) return "🌐 Network";
	if (lowerMessage.includes("crawl") || lowerMessage.includes("session")) return "🕷️ Crawler";
	if (lowerMessage.includes("playwright") || lowerMessage.includes("chrome")) return "🎭 Browser";
	if (lowerMessage.includes("client") || lowerMessage.includes("socket")) return "🔌 Connection";
	if (lowerMessage.includes("retry")) return "🔄 Retry";
	if (lowerMessage.includes("page")) return "📄 Page";
	return "📝 System";
}

interface LogItemProps {
	log: ControllerLog;
	stableIndex: number;
	onCopy: (text: string) => void;
}

function LogItem({ log, stableIndex, onCopy }: LogItemProps) {
	const config = LOG_LEVELS[log.level];
	const Icon = config.icon;
	const category = getLogCategory(log.message);

	return (
		<div className="group relative py-3 px-3 border-b border-miku-border/60 hover:bg-white/55 transition-colors duration-200">
			<div className="flex items-start gap-3">
				{/* Index number */}
				<span className="text-miku-muted font-mono text-xs mt-1 select-none font-bold min-w-6">
					{String(stableIndex).padStart(2, "0")}
				</span>

				{/* Level icon */}
				<div
					className={`p-1.5 rounded-lg ${config.bgColor} ${config.borderColor} border shrink-0 mt-0.5`}
				>
					<Icon className={`w-3.5 h-3.5 ${config.color}`} />
				</div>

				{/* Content */}
				<div className="flex-1 min-w-0">
					{/* Header row */}
					<div className="flex items-center gap-2 mb-1.5 flex-wrap">
						<span
							className={`text-[0.625rem] font-bold px-2 py-0.5 rounded-full ${config.bgColor} ${config.labelColor} border ${config.borderColor}`}
						>
							{config.label}
						</span>

						<span className="text-[0.625rem] text-miku-muted">{category}</span>

						{/* Copy button - appears on hover */}
						<button
							type="button"
							onClick={() => onCopy(log.message)}
							className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity p-1 rounded hover:bg-miku-text/10 text-miku-muted hover:text-miku-text"
							title="Copy log message"
							aria-label="Copy log message"
						>
							<Copy className="w-3 h-3" aria-hidden="true" />
						</button>
					</div>

					{/* Message */}
					<p className="text-sm text-miku-text leading-relaxed break-all">
						{highlightUrls(log.message)}
					</p>
				</div>
			</div>
		</div>
	);
}

interface LogsSectionProps {
	logs: readonly ControllerLog[];
	clearLogs: () => void;
}

export const LogsSection = memo(function LogsSection({
	logs,
	clearLogs,
}: Readonly<LogsSectionProps>) {
	const [filterLevel, setFilterLevel] = useState<LogLevel | "all">("all");
	const [copyFeedback, setCopyFeedback] = useState<{ id: number; copied: boolean } | null>(null);

	const filteredLogs = useMemo(() => {
		if (filterLevel === "all") return logs;
		return logs.filter((log) => log.level === filterLevel);
	}, [logs, filterLevel]);

	/** Reports both outcomes; the write is rejected when clipboard permission is denied. */
	const handleCopy = (text: string) => {
		const report = (copied: boolean) => {
			const id = Date.now();
			setCopyFeedback({ id, copied });
			setTimeout(() => setCopyFeedback((prev) => (prev?.id === id ? null : prev)), 2000);
		};
		// navigator.clipboard is absent outside secure contexts; the promise turns that into a failure.
		Promise.resolve()
			.then(() => navigator.clipboard.writeText(text))
			.then(
				() => report(true),
				() => report(false),
			);
	};

	const clearFilter = () => {
		setFilterLevel("all");
	};

	const levelCounts = useMemo(() => countLogLevels(logs), [logs]);
	const levelOptions: { value: LogLevel | "all"; label: string; count: number }[] = [
		{ value: "all", label: "All", count: logs.length },
		...LOG_LEVEL_ORDER.map((level) => ({
			value: level,
			label: LOG_LEVELS[level].filterLabel,
			count: levelCounts[level],
		})),
	];

	return (
		<div className="h-full flex flex-col relative">
			<div className="flex-1 relative z-10 flex flex-col h-full overflow-hidden">
				{/* Header */}
				<div className="flex items-center justify-end pb-3 border-b border-miku-teal/10 shrink-0">
					<div className="flex items-center gap-2">
						{/* Level filter */}
						<div className="flex items-center gap-1 bg-white/55 rounded-lg p-1 border border-miku-border">
							<Filter className="w-3 h-3 text-miku-text/40 ml-1" />
							{levelOptions.map((option) => (
								<button
									type="button"
									key={option.value}
									onClick={() => setFilterLevel(option.value)}
									className={`px-2 py-1 rounded-md text-[0.625rem] font-medium transition-all ${
										filterLevel === option.value
											? "bg-miku-teal text-miku-on-teal shadow-sm"
											: "text-miku-muted hover:text-miku-text hover:bg-miku-text/10"
									}`}
								>
									{option.label}
									{option.count > 0 && <span className="ml-1 font-normal">({option.count})</span>}
								</button>
							))}
						</div>

						{/* Clear logs button */}
						<button
							type="button"
							onClick={clearLogs}
							className="p-2 rounded-lg hover:bg-rose-50 text-miku-muted hover:text-rose-700 transition-colors"
							title="Clear Logs"
							aria-label="Clear Logs"
						>
							<Trash2 className="w-4 h-4" />
						</button>
					</div>
				</div>

				{/* Copy feedback: always mounted so screen readers announce it as a status. */}
				<output
					className={`absolute top-12 left-1/2 -translate-x-1/2 z-50 px-3 py-1.5 rounded-lg text-xs font-medium shadow-sm transition-opacity ${
						copyFeedback ? "opacity-100" : "opacity-0 pointer-events-none"
					} ${copyFeedback?.copied === false ? "bg-rose-600 text-white" : "bg-miku-teal text-miku-on-teal"}`}
				>
					{/* A new node per copy, so a repeated message is announced again. */}
					{copyFeedback && (
						<span key={copyFeedback.id}>
							{copyFeedback.copied ? "Copied to clipboard!" : "Copy failed"}
						</span>
					)}
				</output>

				{/* Filter indicator */}
				{filterLevel !== "all" && (
					<div className="px-4 py-2 bg-miku-teal/5 border-b border-miku-teal/10 flex items-center justify-between">
						<span className="text-xs text-miku-muted">
							Filtering by: <span className="font-medium text-miku-teal-ink">{filterLevel}</span>
						</span>
						<button
							type="button"
							onClick={clearFilter}
							className="text-xs text-miku-muted hover:text-miku-text flex items-center gap-1"
						>
							<X className="w-3 h-3" />
							Clear filter
						</button>
					</div>
				)}

				{/* Logs list */}
				<div className="flex-1 overflow-y-auto">
					{filteredLogs.length > 0 ? (
						filteredLogs.map((log, index) => (
							<LogItem
								key={log.id}
								log={log}
								stableIndex={filteredLogs.length - index}
								onCopy={handleCopy}
							/>
						))
					) : (
						<div className="h-full flex flex-col items-center justify-center text-miku-muted">
							<Filter className="w-12 h-12 mb-4 text-miku-text/20" />
							<p className="text-sm font-medium">No logs match the filter</p>
							<button
								type="button"
								onClick={clearFilter}
								className="mt-2 text-xs text-miku-teal-ink hover:underline"
							>
								Clear filter
							</button>
						</div>
					)}
				</div>
			</div>
		</div>
	);
});
