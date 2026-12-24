import { ArrowUpRight, CornerDownRight, Info } from "lucide-react";
import { memo, type RefObject, useMemo, useRef, useState } from "react";
import type { CrawledPage, CrawlResult } from "../../shared/contracts";
import { parseContentType } from "../../shared/documentKind";
import { MAX_EXTRACTED_LINKS_PER_PAGE } from "../../shared/links";
import { useFocusHandoff } from "../hooks/useFocusHandoff";
import SourceView from "./SourceView";
import { Sticker } from "./Sticker";
import { createPageCache, type HtmlDocument, pageIdentity, usePageContent } from "./usePageContent";

export type PageCardView = Pick<CrawledPage, "id" | "url" | "title" | "description"> &
	Partial<Pick<CrawledPage, "details" | "contentType">>;
type View = "reader" | "links" | "source";
const scopes = ["All", "Internal", "External"] as const;
function LinksView({
	document,
	captured,
}: {
	document: HtmlDocument;
	captured: ReadonlyMap<string, CrawledPage>;
}) {
	const [scope, setScope] = useState<(typeof scopes)[number]>("All");
	const links = useMemo(() => {
		const origin = document.origin;
		return document.links.map((link) => ({
			...link,
			kind: new URL(link.url).origin === origin ? "Internal" : "External",
		}));
	}, [document]);
	const visible = scope === "All" ? links : links.filter((link) => link.kind === scope);
	return (
		<div className="link-view">
			<div className="link-filters">
				{scopes.map((filter) => (
					<button
						key={filter}
						type="button"
						aria-pressed={scope === filter}
						onClick={() => setScope(filter)}
					>
						{filter}
					</button>
				))}
			</div>
			{document.truncated && (
				<p>Showing links from the first {MAX_EXTRACTED_LINKS_PER_PAGE.toLocaleString()} anchors.</p>
			)}
			{visible.length === 0 ? (
				<p className="empty">
					{scope === "All" ? "No links found." : `No ${scope.toLowerCase()} links found.`}
				</p>
			) : (
				<ul>
					{visible.map((link) => (
						<li key={link.url}>
							<div className="link-meta">
								<b>{link.kind}</b>
								{captured.has(link.url) && <span>Captured</span>}
								{link.nofollow && <span>No follow</span>}
							</div>
							<a href={link.url} target="_blank" rel="noopener noreferrer">
								{link.url}
								<ArrowUpRight size={15} />
							</a>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

function ResultDetails({
	result,
	onSelect,
}: {
	result: CrawlResult;
	onSelect: (url: string) => void;
}) {
	return (
		<>
			<div className="result-facts">
				{result.statusCode !== null && (
					<b data-outcome={result.outcome}>HTTP {result.statusCode}</b>
				)}
				<span>Depth {result.depth}</span>
				{result.responseMs !== null && (
					<span>{result.responseMs === 0 ? "<1" : result.responseMs.toLocaleString()} ms</span>
				)}
				{result.retries > 0 && <span>Retries {result.retries}</span>}
			</div>
			{result.redirectUrl !== null && (
				<p className="route-detail">
					<CornerDownRight size={14} /> Last redirect to{" "}
					<span title={result.redirectUrl}>{result.redirectUrl}</span>
				</p>
			)}
			{result.parentUrl && (
				<div className="route-detail">
					Found on{" "}
					<button
						type="button"
						title={result.parentUrl}
						onClick={() => {
							if (result.parentUrl) onSelect(result.parentUrl);
						}}
					>
						{result.parentUrl}
					</button>
				</div>
			)}
		</>
	);
}

export function issueLabel(result: CrawlResult) {
	if (result.outcome === "success") return "Redirected";
	return result.outcome === "failure" ? "Failed" : "Skipped";
}

interface InspectorProps {
	/** Takes the focus when what holds it is replaced, such as by the next page that is followed. */
	panel: RefObject<HTMLElement | null>;
	crawlId: string;
	/** The page is only the newest one, not one that the user chose. */
	following: boolean;
	result: CrawlResult | undefined;
	onSelect: (url: string) => void;
	captured: ReadonlyMap<string, CrawledPage>;
}

export function PageInspector({
	page,
	empty,
	...props
}: InspectorProps & { page: PageCardView | undefined; empty: string }) {
	const [cache] = useState(createPageCache);
	const lastFollowed = useRef(-Infinity);
	const [view, setView] = useState<View>("reader");
	const { result, onSelect, crawlId, panel } = props;
	const handOver = useFocusHandoff(panel);
	if (page)
		return (
			<StoredPageInspector
				key={pageIdentity(crawlId, page.id)}
				{...props}
				page={page}
				cache={cache}
				lastFollowed={lastFollowed}
				view={view}
				setView={setView}
			/>
		);
	if (!result) return <p className="empty">{empty}</p>;
	return (
		<div key={result.url} ref={handOver} className="inspector issue-detail">
			<strong className="inspector-title">{issueLabel(result)}</strong>
			<div className="issue-url">{result.url}</div>
			<ResultDetails result={result} onSelect={onSelect} />
			<p className="issue-reason" data-outcome={result.outcome}>
				<Sticker name={result.outcome === "skip" ? "robot" : "alert"} size={22} />
				{result.reason ?? "No reason recorded for this URL."}
			</p>
			{result.linksFound > 0 && <p>Links found · {result.linksFound}</p>}
		</div>
	);
}

const StoredPageInspector = memo(function StoredPageInspector({
	panel,
	following,
	cache,
	lastFollowed,
	result,
	onSelect,
	crawlId,
	page,
	view,
	setView,
	captured,
}: InspectorProps & {
	cache: ReturnType<typeof createPageCache>;
	lastFollowed: RefObject<number>;
	page: PageCardView;
	view: View;
	setView: (view: View) => void;
}) {
	const { content, retry } = usePageContent(
		cache,
		crawlId,
		page.id,
		page.contentType,
		following,
		lastFollowed,
	);
	const { wordCount, readingTime, language } = page.details ?? {};
	const mediaType = page.contentType && parseContentType(page.contentType).mediaType;
	const html = content.type === "loaded" ? content.document : null;
	const active = html ? view : "source";
	const handOver = useFocusHandoff(panel);
	return (
		<div ref={handOver} className="inspector">
			<strong className="inspector-title">{page.title || page.url}</strong>
			<div className="inspector-tools">
				<div className="page-url" title={page.url}>
					{page.url}
				</div>
				<a
					href={page.url}
					target="_blank"
					rel="noopener noreferrer"
					aria-label="Open original page"
				>
					Open original <ArrowUpRight size={17} />
				</a>
			</div>
			{result && <ResultDetails result={result} onSelect={onSelect} />}
			<div className="meta">
				{mediaType && <span>{mediaType}</span>}
				{wordCount !== undefined && <span>{wordCount} words</span>}
				{readingTime !== undefined && <span>{readingTime} min</span>}
				{language && <span>{language}</span>}
			</div>
			{content.type === "loading" ? (
				<p className="reading-page" role="status">
					Reading stored page…
				</p>
			) : content.type === "error" ? (
				<p ref={handOver} role="alert">
					{content.message}{" "}
					<button type="button" className="secondary" onClick={retry}>
						Retry
					</button>
				</p>
			) : content.source === null ? (
				<p>No source stored for this page.</p>
			) : (
				<>
					<fieldset className="view-switch" aria-label="Page views">
						{html && (
							<>
								<button
									type="button"
									aria-pressed={active === "reader"}
									onClick={() => setView("reader")}
								>
									<Sticker name="reader" size={20} />
									Reader
								</button>
								<button
									type="button"
									aria-pressed={active === "links"}
									onClick={() => setView("links")}
								>
									<Sticker name="links" size={20} />
									Links ({html.links.length})
								</button>
							</>
						)}
						<button
							type="button"
							aria-pressed={active === "source"}
							onClick={() => setView("source")}
						>
							<Sticker name="code" size={20} />
							Source
						</button>
						<span>{content.source.length.toLocaleString()} chars</span>
					</fieldset>
					{content.error && <p role="alert">{content.error}</p>}
					{active === "reader" && html && (
						<>
							<p className="reader-note">
								<Info size={16} />
								Offline reader · External stylesheets and images are omitted.
							</p>
							{html.reader ? (
								<iframe
									className="page-reader"
									title="Page reader"
									sandbox=""
									referrerPolicy="no-referrer"
									srcDoc={html.reader}
								/>
							) : (
								<p className="empty">No readable content found. Try Source.</p>
							)}
						</>
					)}
					{active === "links" && html && <LinksView document={html} captured={captured} />}
					{active === "source" && (
						<SourceView source={content.source} html={html !== null || !!content.error} />
					)}
				</>
			)}
		</div>
	);
});
