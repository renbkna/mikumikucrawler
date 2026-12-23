import type { CrawlResult } from "../../shared/contracts";

/**
 * The crawl drawn as hair. Every page hangs at the end of its own strand, and the strand starts at the
 * page that linked to it. Pages found on the same page share a lock, longest strand last.
 */
export interface Bead {
	result: CrawlResult;
	label: string;
	parent?: Bead;
	x: number;
	y: number;
	/** The horizontal lane its strand hangs in before it curls out to the bead. */
	lane: number;
	/** Where the strand leaves the depth above, and where its own lock begins. */
	exit: number;
	top: number;
}
export interface StrandMap {
	beads: Bead[];
	width: number;
	height: number;
	/** The first line of every depth that has pages, for the scale at the edge. */
	depths: { depth: number; y: number }[];
}

export const ROW = 30;
export const COLUMN = 172;
const ROOT_Y = 34;
const BAND_GAP = 58;
const LOCK_GAP = 20;
const LANE = 2.1;
const MAX_LANES = 14;

export function redirected(result: CrawlResult) {
	return result.redirectUrl !== null;
}

export function shortUrl(url: string, origin: string) {
	const address = new URL(url);
	return (address.origin === origin ? "" : address.host) + address.pathname + address.search;
}

// A single external page can use its host alone. Show the path once that
// host occurs again, and abbreviate subdomains only at a DNS label boundary.
function pageLabel(address: URL, site: URL, repeated: boolean) {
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

function labels(results: readonly CrawlResult[], target: string): Map<string, string> {
	const site = new URL(target);
	const addresses = results.map((result) => ({ result, address: new URL(result.url) }));
	const hosts = new Map<string, number>();
	for (const { address } of addresses) hosts.set(address.host, (hosts.get(address.host) ?? 0) + 1);
	const byUrl = new Map(
		addresses.map(({ result, address }) => [
			result.url,
			result.depth === 0 ? address.host : pageLabel(address, site, hosts.get(address.host) !== 1),
		]),
	);
	// Removing www, scheme or path can collapse different origins onto the same label. Expand only those.
	const uses = new Map<string, number>();
	for (const label of byUrl.values()) uses.set(label, (uses.get(label) ?? 0) + 1);
	for (const [url, label] of byUrl) if (uses.get(label) !== 1) byUrl.set(url, url);
	return byUrl;
}

/** Hangs the crawl in as many columns as fit `available` pixels. It grows downwards, never sideways. */
export function hangStrands(
	results: readonly CrawlResult[],
	target: string,
	available: number,
): StrandMap {
	const columns = Math.max(2, Math.floor(available / COLUMN));
	const pitch = Math.max(COLUMN, available / columns);
	const width = columns * pitch;
	const named = labels(results, target);
	const byUrl = new Map<string, Bead>();
	const levels = new Map<number, CrawlResult[]>();
	for (const result of results) {
		const level = levels.get(result.depth);
		if (level) level.push(result);
		else levels.set(result.depth, [result]);
	}

	const beads: Bead[] = [];
	const depths: StrandMap["depths"] = [];
	let floor = ROOT_Y - BAND_GAP;
	for (const [depth, level] of [...levels].sort(([a], [b]) => a - b)) {
		const top = floor + BAND_GAP;
		depths.push({ depth, y: top });
		if (depth === 0) {
			for (const [index, result] of level.entries()) {
				const x = width / 2;
				const y = top + index * ROW;
				const bead = {
					result,
					label: named.get(result.url) ?? result.url,
					x,
					y,
					lane: x,
					exit: y,
					top: y,
				};
				beads.push(bead);
				byUrl.set(result.url, bead);
				floor = y;
			}
			continue;
		}
		// Pages found on one page stay together. A page whose parent is unknown hangs on its own.
		const groups = new Map<string, CrawlResult[]>();
		for (const result of level) {
			const key = result.parentUrl ?? "";
			const group = groups.get(key);
			if (group) group.push(result);
			else groups.set(key, [result]);
		}
		const rows = Math.max(3, Math.ceil(level.length / columns));
		const filled = Array.from({ length: columns }, () => 0);
		const xOf = (key: string) => byUrl.get(key)?.x ?? width / 2;
		for (const [key, group] of [...groups].sort(([a], [b]) => xOf(a) - xOf(b))) {
			const parent = byUrl.get(key);
			for (let from = 0; from < group.length; from += rows) {
				const lock = group.slice(from, from + rows);
				// Balance the columns first, then stay near the page that links here.
				let column = 0;
				let best = Number.POSITIVE_INFINITY;
				for (let i = 0; i < columns; i++) {
					const cost = (filled[i] ?? 0) + Math.abs((i + 0.28) * pitch - xOf(key)) * 0.22;
					if (cost < best) {
						best = cost;
						column = i;
					}
				}
				const start = filled[column] ?? 0;
				const spine = column * pitch + 40;
				for (const [index, result] of lock.entries()) {
					const y = top + start + index * ROW;
					const lanes = Math.min(MAX_LANES, lock.length - 1 - index);
					const bead: Bead = {
						result,
						label: named.get(result.url) ?? result.url,
						x: spine,
						y,
						lane: spine - 9 - lanes * LANE,
						exit: top - BAND_GAP + 14,
						top: top + start - ROW * 0.8,
						...(parent ? { parent } : {}),
					};
					beads.push(bead);
					byUrl.set(result.url, bead);
				}
				filled[column] = start + lock.length * ROW + LOCK_GAP;
			}
		}
		floor = top + Math.max(...filled) - LOCK_GAP - ROW;
	}
	return { beads, width, height: Math.max(floor, 0) + ROW + 24, depths };
}

/** The bead and every known page above it, start page first. */
export function trailTo(bead: Bead | undefined): Bead[] {
	const trail: Bead[] = [];
	for (let at = bead; at; at = at.parent) trail.unshift(at);
	return trail;
}
