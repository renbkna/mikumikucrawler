import { ArrowUp, X } from "lucide-react";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import type { CrawledPage, CrawlResult, SearchResult } from "../../shared/contracts";
import { MAX_SEARCH_QUERY_LENGTH } from "../../shared/contracts/search";
import { UI_LIMITS } from "../constants";
import type { ControllerLog } from "../hooks/crawlControllerState";
import { DiscoveryMap, redirected, shortUrl } from "./DiscoveryMap";
import { LogsSection } from "./LogsSection";
import { issueLabel, type PageCardView, PageInspector } from "./PageInspector";
import { Sticker } from "./Sticker";

export function searchResultCard(result: SearchResult): PageCardView {
	return {
		id: result.id,
		url: result.url,
		title: result.title,
		description: result.snippet || result.description,
	};
}

const tabs = [
	["Explorer", "depth"],
	["Pages", "pages"],
	["Issues", "alert"],
	["Activity", "activity"],
] as const;
type Tab = (typeof tabs)[number][0];

// Each list can hold 200 rows. Live events redraw only the rows that they change.
interface RowProps {
	selected: boolean;
	onSelect: (url: string) => void;
}

const PageRow = memo(function PageRow({
	page,
	described,
	selected,
	onSelect,
}: RowProps & { page: PageCardView; described: boolean }) {
	return (
		<button
			type="button"
			data-page-id={page.id}
			aria-pressed={selected}
			onClick={() => onSelect(page.url)}
		>
			<Sticker name="pages" size={22} />
			<b>{page.title || page.url}</b>
			<span>{page.url}</span>
			{described && <small>{page.description}</small>}
		</button>
	);
});

const IssueRow = memo(function IssueRow({
	issue,
	origin,
	selected,
	onSelect,
}: RowProps & { issue: CrawlResult; origin: string }) {
	return (
		<button type="button" onClick={() => onSelect(issue.url)} aria-pressed={selected}>
			<b>
				<em data-outcome={issue.outcome}>
					{issueLabel(issue)} {issue.statusCode}
				</em>
				{shortUrl(issue.url, origin)}
			</b>
			<span>{issue.reason ?? issue.redirectUrl ?? issue.url}</span>
		</button>
	);
});

interface PagesProps {
	results: CrawlResult[];
	target: string;
	finished: boolean;
	logs: readonly ControllerLog[];
	clearLogs: () => void;
	crawlId: string;
	crawledPages: CrawledPage[];
	searchResults: SearchResult[];
	searchQuery: string;
	onSearchChange: (text: string) => void;
	searchResultCount: number;
	isSearching: boolean;
	searchError: string | null;
}

export const CrawledPagesSection = memo(function CrawledPagesSection({
	finished,
	results,
	target,
	logs,
	clearLogs,
	crawlId,
	crawledPages,
	searchResults,
	searchQuery,
	onSearchChange,
	searchResultCount,
	isSearching,
	searchError,
}: PagesProps) {
	const [tab, setTab] = useState<Tab>("Explorer");
	const origin = new URL(target).origin;
	const byUrl = useMemo(
		() => new Map(crawledPages.map((page) => [page.url, page])),
		[crawledPages],
	);
	const outcomes = useMemo(() => new Map(results.map((result) => [result.url, result])), [results]);
	const issues = useMemo(
		() => results.filter((result) => result.outcome !== "success" || redirected(result)).reverse(),
		[results],
	);

	const inspector = useRef<HTMLElement>(null);
	const library = useRef<HTMLElement>(null);
	const searchField = useRef<HTMLInputElement>(null);
	const [pinned, setPinned] = useState<string | null>(null);
	const searching = tab === "Pages" && !!searchQuery.trim();
	const pages = useMemo(() => {
		if (!searching) return crawledPages;
		const byId = new Map(crawledPages.map((page) => [page.id, page]));
		return searchResults.map((result) => ({ ...byId.get(result.id), ...searchResultCard(result) }));
	}, [searching, searchResults, crawledPages]);
	// A ranked search window can lose a match as new pages arrive. A pin belongs to the crawl.
	const following = pinned === null && !searching;
	const selected = pinned
		? (byUrl.get(pinned) ?? pages.find((page) => page.url === pinned))
		: pages[0];
	const current = selected
		? outcomes.get(selected.url)
		: pinned
			? outcomes.get(pinned)
			: following
				? results.at(-1)
				: undefined;
	function toggleFollow() {
		if (following) {
			setPinned(selected?.url ?? current?.url ?? null);
			return;
		}
		setPinned(null);
		if (searching) onSearchChange("");
	}
	// The map and the inspector redraw when this changes, so it depends on nothing a live event brings.
	const select = useCallback(
		(url: string) => {
			setPinned(url);
			if (searchQuery && !(searching && searchResults.some((result) => result.url === url)))
				onSearchChange("");
			if (matchMedia("(max-width: 800px)").matches) {
				inspector.current?.focus();
				inspector.current?.scrollIntoView({ block: "start" });
			}
		},
		[searchQuery, searching, searchResults, onSearchChange],
	);
	const emptyDetail =
		!selected && finished
			? (logs.find((log) => log.level === "error")?.message ??
				"This crawl ended without saving a page.")
			: "Stored pages will appear here.";
	return (
		<>
			<section ref={library} className="panel library" aria-label="Crawl explorer">
				<div className="panel-title monitor-tabs">
					{tabs.map(([name, icon]) => (
						<button
							type="button"
							key={name}
							className="tab"
							aria-pressed={tab === name}
							onClick={() => setTab(name)}
						>
							<Sticker name={icon} size={21} />
							{name}{" "}
							{name === "Pages" && <b>{searching ? searchResultCount : crawledPages.length}</b>}
							{name === "Issues" && issues.length > 0 && (
								<b className="issue-count">{issues.length}</b>
							)}
						</button>
					))}
				</div>
				{tab === "Explorer" ? (
					<DiscoveryMap
						results={results}
						target={target}
						selected={current?.url ?? selected?.url}
						finished={finished}
						onSelect={select}
					/>
				) : tab === "Issues" ? (
					<div className="page-list issue-list">
						{issues.length === 0 && (
							<div className="result-empty">
								<Sticker name="robot" size={54} />
								<p>No failures, skips or redirects recorded.</p>
							</div>
						)}
						{issues.map((issue) => (
							<IssueRow
								key={issue.url}
								issue={issue}
								origin={origin}
								selected={current?.url === issue.url}
								onSelect={select}
							/>
						))}
					</div>
				) : tab === "Activity" ? (
					<LogsSection logs={logs} clearLogs={clearLogs} />
				) : (
					<>
						<div className="search-field">
							<Sticker name="search" size={20} />
							<input
								ref={searchField}
								aria-label="Search stored page content"
								placeholder="Search stored pages"
								maxLength={MAX_SEARCH_QUERY_LENGTH}
								value={searchQuery}
								onChange={(event) => {
									setPinned(null);
									onSearchChange(event.target.value);
								}}
							/>
							{searchQuery && (
								<button
									type="button"
									aria-label="Clear page search"
									onClick={() => {
										setPinned(null);
										onSearchChange("");
										// The button is gone once the field is empty.
										searchField.current?.focus();
									}}
								>
									<X size={15} />
								</button>
							)}
						</div>
						{searching && (
							<p role="status">
								{isSearching
									? "Searching…"
									: (searchError ?? `Showing ${pages.length} of ${searchResultCount} matches`)}
							</p>
						)}
						<div className="page-list">
							{pages.map((page) => (
								<PageRow
									key={page.id}
									page={page}
									selected={selected?.id === page.id}
									described={searching}
									onSelect={select}
								/>
							))}
							{pages.length === 0 && !isSearching && !searchError && (
								<div className="result-empty">
									<Sticker name={searching ? "search" : "pages"} size={48} />
									<p>
										{searching
											? "No matches"
											: finished
												? "No stored pages"
												: "No pages stored yet"}
									</p>
								</div>
							)}
							{!searching && pages.length >= UI_LIMITS.MAX_PAGE_BUFFER && (
								<p>Showing latest {UI_LIMITS.MAX_PAGE_BUFFER} pages</p>
							)}
						</div>
					</>
				)}
			</section>
			<section
				ref={inspector}
				tabIndex={-1}
				className="panel inspector-panel"
				aria-label="Page inspector"
			>
				<div className="panel-title">
					<h2>
						<button
							type="button"
							className="back-to-map"
							aria-label="Back to selected tab"
							onClick={() => {
								const section = library.current;
								section
									?.querySelector<HTMLButtonElement>('.tab[aria-pressed="true"]')
									?.focus({ preventScroll: true });
								section?.scrollIntoView({ block: "start" });
							}}
						>
							<ArrowUp size={19} />
						</button>
						<Sticker name="inspect" size={25} />
						Page inspector
					</h2>
					<button
						type="button"
						className="follow"
						aria-pressed={following}
						onClick={toggleFollow}
						disabled={following && !selected && !current}
					>
						<Sticker name="follow" size={19} />
						{following ? "Following" : "Follow latest"}
					</button>
				</div>
				<PageInspector
					panel={inspector}
					following={following}
					page={selected}
					result={current}
					crawlId={crawlId}
					onSelect={select}
					captured={byUrl}
					empty={searching ? "Select a search result to inspect it." : emptyDetail}
				/>
			</section>
		</>
	);
});
