import { Trash2 } from "lucide-react";
import { memo, useEffect, useState } from "react";
import type { ControllerLog } from "../hooks/crawlControllerState";
import { Sticker } from "./Sticker";

const levels = ["all", "info", "success", "warn", "error"] as const;

export const LogsSection = memo(function LogsSection({
	logs,
	clearLogs,
}: {
	logs: readonly ControllerLog[];
	clearLogs: () => void;
}) {
	const [level, setLevel] = useState<(typeof levels)[number]>("all");
	const [report, setReport] = useState<{ message: string } | null>(null);
	useEffect(() => {
		if (!report) return;
		const timer = setTimeout(() => setReport(null), 2000);
		return () => clearTimeout(timer);
	}, [report]);
	async function copy(message: string) {
		try {
			await navigator.clipboard.writeText(message);
			setReport({ message: "Copied" });
		} catch {
			setReport({ message: "Copy failed" });
		}
	}
	const filtered = level === "all" ? logs : logs.filter((log) => log.level === level);
	return (
		<section className="logs" aria-label="System logs">
			<div className="panel-title">
				<h2>
					<Sticker name="terminal" />
					System logs
				</h2>
				<output>{report?.message}</output>
				<button type="button" aria-label="Clear logs" title="Clear logs" onClick={clearLogs}>
					<Trash2 size={16} />
				</button>
			</div>
			<div className="filters">
				{levels.map((value) => (
					<button
						type="button"
						key={value}
						aria-pressed={value === level}
						onClick={() => setLevel(value)}
					>
						{value}{" "}
						<span>
							{value === "all" ? logs.length : logs.filter((log) => log.level === value).length}
						</span>
					</button>
				))}
			</div>
			<ol>
				{filtered.map((log) => (
					<li key={log.id} data-level={log.level}>
						<span>{log.level}</span>
						<p>{log.message}</p>
						<button
							type="button"
							title="Copy log message"
							aria-label="Copy log message"
							onClick={() => void copy(log.message)}
						>
							<Sticker name="copy" size={17} />
						</button>
					</li>
				))}
				{!filtered.length && (
					<li className="empty">{logs.length ? "No matching messages" : "No recorded activity"}</li>
				)}
			</ol>
		</section>
	);
});
