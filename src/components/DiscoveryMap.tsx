import {
	CornerDownRight,
	FileText,
	Heart,
	HeartCrack,
	Maximize,
	Minus,
	Plus,
	SkipForward,
} from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CrawlResult } from "../../shared/contracts";
import { MapBeam, MapLink } from "./MapLink";
import { type BadgeArt, heartArt, wingArt } from "./rootArt";
import { useGlide } from "./useGlide";

export function redirected(result: CrawlResult) {
	return result.redirectUrl !== null;
}

export function shortUrl(url: string, origin: string) {
	const address = new URL(url);
	return (address.origin === origin ? "" : address.host) + address.pathname + address.search;
}

// A single external page can use its host alone. Show the path once that
// host occurs again, and abbreviate subdomains only at a DNS label boundary.
function nodeLabel(address: URL, site: URL, repeated: boolean) {
	const path = address.pathname + address.search;
	if (address.origin === site.origin) return path;
	const suffix = `.${site.hostname.replace(/^www\./, "")}`;
	if (address.hostname.endsWith(suffix) && address.hostname !== site.hostname) {
		const subdomain = address.hostname.slice(0, -suffix.length);
		const port = address.port ? `:${address.port}` : "";
		return subdomain + port + (path === "/" ? "" : ` ${path}`);
	}
	const host = address.host.replace(/^www\./, "");
	return repeated && path !== "/" ? `${host} ${path}` : host;
}

type Point = { x: number; y: number };
type Node = Point & { result: CrawlResult; label: string; parent?: Node };

// Keep siblings together at their recorded depth. Wide levels wrap so even a
// 200-link home page can be explored in two dimensions.
function layoutResults(results: readonly CrawlResult[], target: string) {
	const site = new URL(target);
	const hosts = new Map<string, number>();
	const levels = new Map<number, { result: CrawlResult; address: URL }[]>();
	for (const result of results) {
		const { depth } = result;
		const level = levels.get(depth) ?? [];
		const address = new URL(result.url);
		hosts.set(address.host, (hosts.get(address.host) ?? 0) + 1);
		level.push({ result, address });
		levels.set(depth, level);
	}
	const columns = Math.max(3, Math.ceil(Math.sqrt(results.length * 0.7)));
	const widest = Math.max(1, ...Array.from(levels.values(), (level) => level.length));
	const width = Math.max(360, Math.min(columns, widest) * 174 + 24);
	const nodes: Node[] = [];
	const labelCounts = new Map<string, number>();
	const positions = new Map<string, Node>();
	let y = 62;
	for (const [, level] of [...levels].sort(([a], [b]) => a - b)) {
		const parentOf = (item: CrawlResult) =>
			item.parentUrl ? positions.get(item.parentUrl) : undefined;
		level.sort((a, b) => (parentOf(a.result)?.x ?? 0) - (parentOf(b.result)?.x ?? 0));
		for (let i = 0; i < level.length; i += columns) {
			const row = level.slice(i, i + columns);
			for (const [j, { result, address }] of row.entries()) {
				const label =
					result.depth === 0
						? address.host
						: nodeLabel(address, site, hosts.get(address.host) !== 1);
				labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
				const parent = parentOf(result);
				const point = { x: width / 2 + (j - (row.length - 1) / 2) * 174, y };
				const node = { ...point, result, label, ...(parent ? { parent } : {}) };
				nodes.push(node);
				positions.set(result.url, node);
			}
			y += 88;
		}
		y += 44;
	}
	// Removing www, scheme or path can collapse different origins onto the
	// same label. Expand only ambiguous labels, retaining the concise common case.
	for (const node of nodes) {
		if (labelCounts.get(node.label) !== 1) node.label = node.result.url;
	}
	return { nodes, width, height: y - 70 };
}

function nodeIcon(result: CrawlResult) {
	if (result.outcome === "failure") return HeartCrack;
	if (result.outcome === "skip") return SkipForward;
	if (result.depth === 0) return RootHeart;
	return redirected(result) ? CornerDownRight : FileText;
}

function artwork(layers: BadgeArt) {
	return layers.map(({ d, fill, outline }) => (
		<path
			key={d}
			d={d}
			fill={fill}
			stroke={outline ? "var(--ink)" : "none"}
			strokeWidth={outline}
			strokeLinejoin="round"
		/>
	));
}
const heart = artwork(heartArt);
const wing = artwork(wingArt);

function RootHeart({ size }: { size: string }) {
	return (
		<svg aria-hidden="true" width={size} height={size} viewBox="-32 -32 64 64">
			{heart}
		</svg>
	);
}
function Wings() {
	return ["left", "right"].map((side) => (
		<svg key={side} aria-hidden="true" className={`map-wing ${side}`} viewBox="0 -50 78 84">
			{wing}
		</svg>
	));
}

const focusedAside = (map: HTMLElement) =>
	map.querySelector<HTMLElement>('.map-node:focus:not([aria-pressed="true"])');

/** The scroll position nearest to the current one that shows a node and its focus ring. */
function offsetShowing(node: HTMLElement, map: HTMLElement): ScrollToOptions {
	const nearest = (offset: number, view: number, centre: number, extent: number) => {
		const reach = extent / 2 + 12;
		return Math.min(centre - reach, Math.max(offset, centre + reach - view));
	};
	// A transform centres the node on its offset and moves it. The offset is where it comes to rest.
	return {
		left: nearest(map.scrollLeft, map.clientWidth, node.offsetLeft, node.offsetWidth),
		top: nearest(map.scrollTop, map.clientHeight, node.offsetTop, node.offsetHeight),
	};
}

interface MapNodeProps {
	result: CrawlResult;
	label: string;
	x: number;
	y: number;
	/** The node waits for the link that leads to it. */
	drawn: boolean;
	onPath: boolean;
	selected: boolean;
	hinted: boolean;
	onSelect: (url: string) => void;
	onHint: (url: string | null) => void;
}

const MapNode = memo(function MapNode({
	result,
	label,
	x,
	y,
	drawn,
	onPath,
	selected,
	hinted,
	onSelect,
	onHint,
}: MapNodeProps) {
	const button = useRef<HTMLButtonElement>(null);
	useGlide(button, x, y);
	// A new layout can move the element in the document, which would start its animations again.
	const [revealed, setRevealed] = useState(false);
	const { url } = result;
	const root = result.depth === 0;
	const Icon = nodeIcon(result);
	// Let CSS trim only the prefix so the domain ending or page identifier survives.
	const tail = root ? Math.min(7, label.length - label.lastIndexOf(".") - 1) : 4;
	return (
		<button
			ref={button}
			type="button"
			className="map-node"
			data-draw={drawn && !revealed}
			onAnimationEnd={() => setRevealed(true)}
			data-outcome={result.outcome}
			data-root={root}
			data-path={onPath}
			aria-label={`Inspect ${url} · ${result.outcome}`}
			aria-pressed={selected}
			data-hint={hinted}
			onPointerEnter={(event) => {
				if (event.pointerType !== "touch") onHint(url);
			}}
			onPointerLeave={() => onHint(null)}
			onFocus={(event) => {
				if (event.currentTarget.matches(":focus-visible")) onHint(url);
			}}
			onBlur={() => onHint(null)}
			style={{ left: x, top: y }}
			onClick={() => onSelect(url)}
		>
			{root && <Wings />}
			<Icon size="1.15em" strokeWidth={2.6} aria-hidden="true" />
			<span className="map-label">
				<span>{label.slice(0, -tail)}</span>
				{label.slice(-tail)}
			</span>
		</button>
	);
});

/**
 * Only the newest links are drawn, so a burst of results stays cheap. The others appear together
 * with their pages. At 20 pages a second every link is still drawn to its end.
 */
const MAX_BEAMS = 12;

interface MapProps {
	results: readonly CrawlResult[];
	target: string;
	selected: string | undefined;
	finished: boolean;
	onSelect: (url: string) => void;
}

export const DiscoveryMap = memo(function DiscoveryMap({
	results,
	target,
	selected,
	finished,
	onSelect,
}: MapProps) {
	const scene = useMemo(() => layoutResults(results, target), [results, target]);
	const [hint, setHint] = useState<string | null>(null);
	useEffect(() => {
		if (!hint) return;
		const dismiss = (event: KeyboardEvent) => {
			if (event.key === "Escape") setHint(null);
		};
		document.addEventListener("keydown", dismiss);
		return () => document.removeEventListener("keydown", dismiss);
	}, [hint]);
	// Returning from another tab should show the existing tree immediately.
	const [initialUrls] = useState(() => new Set(results.map((result) => result.url)));
	const viewport = useRef<HTMLDivElement>(null);
	const [size, setSize] = useState({ width: 0, height: 0 });
	const [zoom, setZoom] = useState<number | null>(null);
	useLayoutEffect(() => {
		const element = viewport.current;
		if (!element) return;
		setSize({ width: element.clientWidth, height: element.clientHeight });
		const observer = new ResizeObserver(([entry]) => {
			if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	const fit = Math.min(1.3, size.width / scene.width, size.height / scene.height);
	const minimum = Math.min(0.82, size.width / Math.min(scene.width, 546));
	const scale = zoom === null ? Math.max(minimum, fit) : zoom === 0 ? fit : zoom;
	const width = Math.max(size.width, scene.width * scale);
	const height = Math.max(size.height, scene.height * scale);
	// Cards and SVG curves interpolate in the same pixel space, even when the map resizes.
	const sx = width / scene.width;
	const sy = height / scene.height;
	const active = scene.nodes.find((node) => node.result.url === selected);
	// Parents only link to nodes already placed in this layout. A missing
	// parent ends the trail, including during partial recovery.
	const trail: Node[] = [];
	for (let node = active; node; node = node.parent) trail.push(node);
	trail.reverse();
	const route = new Set(trail);
	const isNew = ({ parent, result }: Node) => !!parent && !initialUrls.has(result.url);
	const links = scene.nodes.flatMap((node) =>
		node.parent
			? [
					{
						key: node.result.url,
						fromX: node.parent.x * sx,
						fromY: node.parent.y * sy,
						toX: node.x * sx,
						toY: node.y * sy,
						depth: node.result.depth,
						active: route.has(node),
						drawn: isNew(node),
					},
				]
			: [],
	);
	const newest = new Set(results.slice(-MAX_BEAMS).map(({ url }) => url));
	const x = active ? active.x * sx : width / 2;
	const y = active ? active.y * sy : height / 2;
	// Scrolling makes the browser lay out the page at once. Several results can arrive between two
	// frames, so the map scrolls once, right before the next frame.
	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			const map = viewport.current;
			// The map follows the selection, except while the keyboard is on another node.
			if (map && !focusedAside(map))
				map.scrollTo({ left: x - size.width / 2, top: y - size.height / 2 });
		});
		return () => cancelAnimationFrame(frame);
	}, [x, y, size.width, size.height]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Every new layout can move the focused node.
	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			const map = viewport.current;
			const node = map && focusedAside(map);
			if (node) map.scrollTo(offsetShowing(node, map));
		});
		return () => cancelAnimationFrame(frame);
	}, [scene, sx, sy, size]);
	return (
		<div className="discovery">
			{trail.length > 0 && (
				<nav className="map-trail" aria-label="Discovery path">
					{trail.map(({ result, label }) => (
						<button
							type="button"
							key={result.url}
							title={result.url}
							aria-current={result.url === selected ? "page" : undefined}
							aria-label={`Go to ${result.url}`}
							onClick={() => onSelect(result.url)}
						>
							{label}
						</button>
					))}
				</nav>
			)}
			<div className="map-viewport" ref={viewport}>
				<div className="map-world" style={{ width, height, fontSize: scale * 16 }}>
					<svg className="map-lines" data-dense={results.length > 14} aria-hidden="true">
						{links.map(({ key, ...link }) => (
							<MapLink key={key} {...link} />
						))}
					</svg>
					<div className="map-beams">
						{links.map(
							({ key, drawn, ...link }) =>
								drawn && newest.has(key) && <MapBeam key={key} {...link} />,
						)}
					</div>
					{scene.nodes.map((node) => {
						const { url } = node.result;
						return (
							<MapNode
								key={url}
								result={node.result}
								label={node.label}
								x={node.x * sx}
								y={node.y * sy}
								drawn={isNew(node)}
								onPath={route.has(node)}
								selected={selected === url}
								hinted={hint === url}
								onSelect={onSelect}
								onHint={setHint}
							/>
						);
					})}
					{!scene.nodes.length && (
						<div className="map-empty">
							<Heart fill="currentColor" aria-hidden="true" />
							<b>{new URL(target).host}</b>
							<span>{finished ? "No discovery data" : "Waiting for the first result…"}</span>
						</div>
					)}
				</div>
			</div>
			{hint && (
				<div role="tooltip" className="map-hint" key={hint}>
					{hint}
				</div>
			)}
			<div className="map-tools">
				<div className="map-legend">
					<span>Saved</span>
					<span>Skipped</span>
					<span>Failed</span>
				</div>
				{/* A disabled button would lose the focus at its limit. */}
				<div className="map-zoom">
					<button
						type="button"
						aria-label="Zoom out"
						aria-disabled={scale <= 0.5}
						onClick={() => {
							if (scale > 0.5) setZoom(Math.max(0.5, scale - 0.2));
						}}
					>
						<Minus size={16} />
					</button>
					<button
						type="button"
						aria-label="Fit discovery map"
						aria-pressed={zoom === 0}
						onClick={() => setZoom(zoom === 0 ? null : 0)}
					>
						<Maximize size={16} />
					</button>
					<button
						type="button"
						aria-label="Zoom in"
						aria-disabled={scale >= 2}
						onClick={() => {
							if (scale < 2) setZoom(Math.min(2, scale + 0.2));
						}}
					>
						<Plus size={16} />
					</button>
				</div>
			</div>
		</div>
	);
});
