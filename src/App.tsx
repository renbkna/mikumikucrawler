import { ArrowLeft, ArrowUpRight, Pause, Sparkle, Square, X } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ActionButtons } from "./components/ActionButtons";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { CoverArt } from "./components/CoverArt";
import { CrawlerForm } from "./components/CrawlerForm";
import { CrawlStatistics } from "./components/CrawlStatistics";
import { ProgressBar } from "./components/ProgressBar";
import { Sticker } from "./components/Sticker";
import { BeamLoop, SoundControl, TheatreOverlay, useBeam } from "./components/TheatreOverlay";
import { ToastRegion } from "./components/ToastNotification";
import { isTerminalRunPhase } from "./hooks/crawlControllerState";
import { useCrawlController } from "./hooks/useCrawlController";
import { useFocusHandoff } from "./hooks/useFocusHandoff";
import { useToast } from "./hooks/useToast";

const ConfigurationView = lazy(async () => ({
	default: (await import("./components/ConfigurationView")).ConfigurationView,
}));
const ExportDialog = lazy(async () => ({
	default: (await import("./components/ExportDialog")).ExportDialog,
}));
const ResumeSessionsPanel = lazy(async () => ({
	default: (await import("./components/ResumeSessionsPanel")).ResumeSessionsPanel,
}));
const CrawledPagesSection = lazy(async () => ({
	default: (await import("./components/CrawledPagesSection")).CrawledPagesSection,
}));

type Dialog = "settings" | "saved" | { kind: "export" | "stop"; crawlId: string } | null;

function revealStats(section: HTMLElement | null) {
	section?.scrollIntoView({ block: "nearest" });
}

export default function App() {
	const [dialog, setDialog] = useState<Dialog>(null);
	const [showDetails, setShowDetails] = useState(false);
	const [editing, setEditing] = useState(false);
	const { toasts, addToast, dismissToast } = useToast();
	const crawl = useCrawlController({ addToast });
	const beam = useBeam(crawl.isCrawling, (source) =>
		addToast(
			"warning",
			source === "Preview"
				? "Song preview unavailable."
				: `${source} unavailable. Opening the crawl monitor.`,
		),
	);
	const close = () => setDialog(null);
	const configure = () => setDialog("settings");
	const id = crawl.activeCrawlId;
	const workspace = beam.cue !== "Charging" && (!editing || crawl.isCrawling) ? id : null;
	const settings = crawl.crawlOptions;
	const latest = crawl.logs[0];
	const pageLimit = (crawl.activeCrawlOptions ?? settings).maxPages;
	const summary =
		crawl.stopReason ??
		(crawl.runPhase === "completed"
			? crawl.stats.pagesScanned >= pageLimit
				? "Page limit reached"
				: "No more eligible links"
			: latest?.message);
	const heading = useRef<HTMLHeadingElement>(null);
	const handOver = useFocusHandoff(heading);
	const inIntro = beam.cue !== null;
	const view = workspace ?? "launch";
	const covered = inIntro || dialog !== null;
	const seen = useRef({ view, covered });
	// A new view, or a dialog that closes after its opener has gone, leaves the focus on the body.
	useEffect(() => {
		const before = seen.current;
		seen.current = { view: covered ? before.view : view, covered };
		if (covered || (before.view === view && !before.covered)) return;
		if (document.activeElement === document.body)
			heading.current?.focus({ preventScroll: before.view === view });
	}, [view, covered]);
	const crawlDialog = typeof dialog === "object" ? dialog : null;
	const forceStop = crawlDialog?.kind === "stop";
	if (forceStop && (crawlDialog.crawlId !== id || !crawl.canForceStop)) setDialog(null);
	// An export that is still open keeps its crawl when the monitor shows another one.
	if (crawlDialog?.kind === "export" && crawlDialog.crawlId === id && !crawl.canExport)
		setDialog(null);

	async function start(quick: boolean) {
		if (quick) beam.skip();
		else beam.launch();
		const result = await crawl.startCrawl();
		if (result !== "failed") setEditing(false);
		if (result !== "started") beam.skip();
	}

	return (
		<div className={workspace ? "app monitor" : "app lobby"}>
			<header className="topbar">
				<div className="brand">
					<img src="/icons/miku-192.png" alt="" />
					Miku Miku <span>Crawler</span>
				</div>
				<nav aria-label="Crawl tools">
					<SoundControl {...beam} />
					{beam.playing && workspace && (
						<button
							type="button"
							className="icon-btn"
							ref={handOver}
							onClick={beam.skip}
							aria-label="Stop music"
							title="Stop music"
						>
							<X size={17} />
						</button>
					)}
					{!crawl.isCrawling && (
						<button
							className="saved"
							aria-label="Saved crawls"
							type="button"
							onClick={() => setDialog("saved")}
						>
							<Sticker name="folder" size={27} />
							<span>Saved crawls</span>
							{crawl.resumableSessions.length > 0 && <b>{crawl.resumableSessions.length}</b>}
							{crawl.resumableSessionsError && <strong>!</strong>}
						</button>
					)}
					<button
						type="button"
						className="icon-btn"
						aria-label="Crawl settings"
						title="Settings"
						onClick={configure}
					>
						<Sticker name="mixer" size={27} />
					</button>
				</nav>
			</header>
			{workspace && id ? (
				<main className="dashboard">
					<section className="run" data-phase={crawl.runPhase}>
						<div className="beam-strip" aria-hidden="true">
							{!beam.cue && (crawl.isCrawling || beam.playing) && <BeamLoop />}
							{crawl.isCrawling && crawl.storedPageCount > 0 && (
								<span key={crawl.storedPageCount} />
							)}
						</div>
						<h1
							className="run-title"
							ref={heading}
							tabIndex={-1}
							title={crawl.activeCrawlOptions?.target}
						>
							{crawl.activeCrawlOptions?.target}
						</h1>
						<ProgressBar
							stored={crawl.storedPageCount}
							limit={pageLimit}
							progress={crawl.progress}
							runPhase={crawl.runPhase}
							stats={crawl.stats}
							connection={crawl.connectionState}
						/>
						<div className="actions">
							{crawl.isCrawling ? (
								<>
									<button
										type="button"
										className="primary"
										ref={handOver}
										aria-disabled={!crawl.canPause}
										onClick={crawl.canPause ? crawl.pauseCrawl : undefined}
									>
										<Pause size={16} />
										Pause crawl
									</button>
									<button
										type="button"
										className="secondary danger"
										aria-disabled={!crawl.canForceStop}
										onClick={() => {
											if (crawl.canForceStop) setDialog({ kind: "stop", crawlId: id });
										}}
									>
										<Square size={14} />
										Force stop
									</button>
								</>
							) : (
								<>
									{(crawl.runPhase === "paused" || crawl.runPhase === "interrupted") && (
										<button
											type="button"
											className="primary"
											ref={handOver}
											aria-disabled={!crawl.canStart}
											onClick={() => {
												if (!crawl.canStart) return;
												beam.skip();
												void crawl.resumeCrawl(id);
											}}
										>
											Resume crawl
										</button>
									)}
									<button
										type="button"
										className="secondary"
										onClick={() => {
											beam.skip();
											setEditing(true);
											setShowDetails(false);
										}}
									>
										<ArrowLeft size={16} />
										New crawl
									</button>
								</>
							)}
						</div>
					</section>
					<Suspense fallback={<p role="status">Loading monitor…</p>}>
						<div className="streams" key={id}>
							<CrawledPagesSection
								finished={isTerminalRunPhase(crawl.runPhase)}
								results={crawl.results}
								target={crawl.activeCrawlOptions?.target ?? crawl.target}
								logs={crawl.logs}
								clearLogs={crawl.clearLogs}
								crawlId={id}
								crawledPages={crawl.crawledPages}
								searchResults={crawl.searchResults}
								searchQuery={crawl.searchQuery}
								onSearchChange={crawl.setSearchQuery}
								searchResultCount={crawl.searchResultCount}
								isSearching={crawl.isSearchingPages}
								searchError={crawl.pageSearchError}
							/>
						</div>
					</Suspense>
					{showDetails && (
						<section ref={revealStats} className="details" aria-label="Crawl statistics">
							<CrawlStatistics
								stats={crawl.stats}
								queueStats={crawl.queueStats}
								live={crawl.isCrawling}
								pages={crawl.crawledPages}
							/>
						</section>
					)}
					<div className="summary">
						<div className="totals">
							<span>
								<b>{crawl.storedPageCount}</b> saved
							</span>
							<span className="failures">
								<b>{crawl.stats.failureCount}</b> failed
							</span>
							<span className="skips">
								<b>{crawl.stats.skippedCount}</b> skipped
							</span>
						</div>
						<div className="ticker" title={summary}>
							{summary}
						</div>
						<ActionButtons
							storedPageCount={crawl.storedPageCount}
							canExport={crawl.canExport}
							onExport={() => setDialog({ kind: "export", crawlId: id })}
							showDetails={showDetails}
							setShowDetails={setShowDetails}
						/>
					</div>
				</main>
			) : (
				<>
					<main className="poster">
						<CoverArt />
						<div className="intro">
							<div className="title-sticker">
								<span className="kana" lang="ja">
									ミクミクビーム！
								</span>
								<h1 ref={heading} tabIndex={-1}>
									<span>Miku Miku</span>{" "}
									<em>
										Crawler<b>!</b>
									</em>
								</h1>
								<svg className="swoosh" viewBox="0 0 550 54" aria-hidden="true">
									<defs>
										<path
											id="title-underline"
											d="M8 32 Q220 -9 474 26 Q510 -8 518 14 Q526 30 487 30 Q524 37 543 49"
										/>
									</defs>
									<use
										href="#title-underline"
										stroke="var(--ink)"
										strokeWidth="12"
										strokeLinecap="round"
										fill="none"
									/>
									<use
										href="#title-underline"
										stroke="var(--lemon)"
										strokeWidth="6"
										strokeLinecap="round"
										fill="none"
									/>
								</svg>
								<Sparkle className="star big" aria-hidden="true" />
								<Sparkle className="star small" aria-hidden="true" />
							</div>
							<CrawlerForm
								target={crawl.target}
								setTarget={(target) => crawl.setCrawlOptions({ target })}
								canStart={crawl.canStart}
								onStart={start}
								onConfigure={configure}
							/>
							{id && !inIntro && (
								<button type="button" className="return" onClick={() => setEditing(false)}>
									Back to results <ArrowUpRight size={16} />
								</button>
							)}
							{crawl.resumableSessionsError && (
								<button type="button" className="return" onClick={() => setDialog("saved")}>
									Saved crawls need attention <ArrowUpRight size={16} />
								</button>
							)}
						</div>
					</main>
					<footer className="credit">
						<button
							type="button"
							className="track"
							onClick={beam.playing ? beam.skip : beam.preview}
							aria-label={beam.playing ? "Stop song preview" : "Play song preview"}
							aria-describedby="track-name"
							data-playing={beam.playing}
						>
							<span className="vinyl">
								<Sticker name="record" size={46} />
								<span className="play-mark" />
							</span>
							<span id="track-name" className="track-name">
								<b>M@GICAL☆CURE! LOVE ♥ SHOT!</b>
								<span>SAWTOWNE feat. Hatsune Miku</span>
							</span>
						</button>
						<button
							className="readouts"
							type="button"
							onClick={configure}
							aria-label="Edit crawl settings"
						>
							<span>
								<Sticker name="depth" size={19} />
								Depth <b>{settings.crawlDepth}</b>
							</span>
							<span>
								<Sticker name="pages" size={19} />
								<b>{settings.maxPages}</b> pages
							</span>
							<span>
								<Sticker name="web" size={19} />
								{settings.followExternalLinks ? "External links on" : "Same origin"}
							</span>
							<span>
								<Sticker name="clock" size={19} />
								{settings.crawlDelay / 1000}s delay
							</span>
						</button>
						<small className="creator-credit">
							<a
								href="https://github.com/renbkna"
								target="_blank"
								rel="noopener noreferrer"
								aria-label="renbkna on GitHub"
							>
								<strong aria-hidden="true">R</strong>renbkna
							</a>
							<a
								href="https://github.com/renbkna/mikumikucrawler"
								target="_blank"
								rel="noopener noreferrer"
								aria-label="Miku Miku Crawler on GitHub"
								title="View repository on GitHub"
							>
								<img src="/icons/github.svg" width="18" height="18" alt="" />
							</a>
						</small>
					</footer>
				</>
			)}
			<ToastRegion
				toasts={toasts}
				visible={!dialog && !beam.cue}
				onDismiss={dismissToast}
				fallback={heading}
			/>
			{beam.cue && (
				<TheatreOverlay beam={beam} canPause={crawl.canPause} pause={crawl.pauseCrawl} />
			)}
			<Suspense
				fallback={
					<p className="loading-panel" role="status">
						Loading…
					</p>
				}
			>
				{dialog === "settings" && (
					<ConfigurationView
						onClose={close}
						options={crawl.crawlOptions}
						editingNextRun={
							crawl.activeCrawlOptions !== null && !isTerminalRunPhase(crawl.runPhase)
						}
						onSave={(options) => {
							crawl.setCrawlOptions(options);
							addToast("success", "Settings saved");
						}}
					/>
				)}
				{crawlDialog?.kind === "export" && (
					<ExportDialog
						onClose={close}
						onExport={(format) => crawl.exportCrawl(crawlDialog.crawlId, format)}
					/>
				)}
				{dialog === "saved" && (
					<ResumeSessionsPanel
						sessions={crawl.resumableSessions}
						isLoading={crawl.resumableSessionsLoading}
						fetchError={crawl.resumableSessionsError}
						isActionPending={crawl.isSavedMutationPending}
						onRefresh={crawl.refreshResumableSessions}
						onDelete={crawl.deleteResumableSession}
						onClose={() => setDialog((current) => (current === "saved" ? null : current))}
						onResume={async (sessionId) => {
							beam.skip();
							const outcome = await crawl.resumeCrawl(sessionId);
							if (outcome?.ok) setEditing(false);
							return outcome;
						}}
					/>
				)}
				{forceStop && (
					<ConfirmDialog
						title="Force stop?"
						message="Force stop this crawl and clear its pending queue?"
						confirmLabel="Force Stop"
						onConfirm={() => {
							close();
							void crawl.forceStopCrawl();
						}}
						onCancel={close}
					/>
				)}
			</Suspense>
		</div>
	);
}
