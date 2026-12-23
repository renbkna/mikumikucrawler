import type { Bead, StrandMap } from "./strands";

/** What the crawl reports about work that has no page yet. */
export interface Backlog {
	waiting: number;
	active: number;
}

export interface StageView {
	map: StrandMap;
	/** World units to CSS pixels. */
	scale: number;
	/** URLs from the start page to the selected one. */
	route: ReadonlySet<string>;
	backlog: Backlog | null;
	/** Where the singer's mane enters the stage, in CSS pixels from its left edge. */
	entry: number;
}

interface Strand {
	bead: Bead;
	x: number;
	y: number;
	lane: number;
	top: number;
	exit: number;
	/** 0 has just left its parent, 1 has reached its page. */
	grown: number;
}

const GROW_SECONDS = 0.55;
const SETTLE = 9;
const MAX_FRINGE = 160;
const SWAY_SECONDS = 1.4;

/** Reads the palette the stylesheet owns, so the canvas and the page cannot drift apart. */
function palette(canvas: HTMLCanvasElement) {
	const style = getComputedStyle(canvas);
	const read = (name: string) => {
		const value = style.getPropertyValue(`--strand-${name}`).trim();
		if (!value) throw new Error(`Missing colour --strand-${name}`);
		return value;
	};
	return {
		base: read("base"),
		deep: read("deep"),
		tip: read("tip"),
		route: read("route"),
		loose: read("loose"),
	};
}

const spread = (seed: number) => {
	const value = Math.sin(seed * 91.7) * 47453.5453;
	return value - Math.floor(value);
};

/**
 * Draws the strands behind the page buttons and moves both together. It draws only while something
 * moves: a finished, untouched map costs nothing.
 */
export class StrandStage {
	private readonly context: CanvasRenderingContext2D | null;
	private readonly colours: ReturnType<typeof palette>;
	private readonly still = matchMedia("(prefers-reduced-motion: reduce)");
	private readonly strands = new Map<string, Strand>();
	private view: StageView | null = null;
	private frame = 0;
	private last = 0;
	/** Seconds since the newest page arrived. Its pulse makes the hair swing once. */
	private swing = SWAY_SECONDS;
	private readonly resize = new ResizeObserver(() => this.invalidate());

	constructor(
		private readonly canvas: HTMLCanvasElement,
		private readonly viewport: HTMLElement,
		private readonly nodeOf: (url: string) => HTMLElement | undefined,
	) {
		this.context = canvas.getContext("2d");
		this.colours = palette(canvas);
		viewport.addEventListener("scroll", this.invalidate, { passive: true });
		this.resize.observe(viewport);
	}

	dispose() {
		cancelAnimationFrame(this.frame);
		this.resize.disconnect();
		this.viewport.removeEventListener("scroll", this.invalidate);
		this.canvas.width = this.canvas.height = 0;
	}

	show(view: StageView) {
		// Coming back from another tab shows the existing map at once. Only new pages grow.
		const first = this.view === null || this.still.matches;
		const present = new Set<string>();
		for (const bead of view.map.beads) {
			const { url } = bead.result;
			present.add(url);
			const known = this.strands.get(url);
			if (known && !first) known.bead = bead;
			else {
				const { x, y, lane, top, exit } = bead;
				this.strands.set(url, { bead, x, y, lane, top, exit, grown: first ? 1 : 0 });
				if (!first) this.swing = 0;
			}
		}
		for (const url of this.strands.keys()) if (!present.has(url)) this.strands.delete(url);
		this.view = view;
		this.last = 0;
		// The buttons must be in place before the browser paints, so the first step is synchronous.
		this.step(0);
		this.invalidate();
	}

	private readonly invalidate = () => {
		if (!this.frame) this.frame = requestAnimationFrame(this.tick);
	};

	private readonly tick = (now: number) => {
		this.frame = 0;
		const seconds = this.last ? Math.min(0.05, (now - this.last) / 1000) : 1 / 60;
		this.last = now;
		const moving = this.step(seconds);
		this.draw();
		if (moving) this.invalidate();
		else this.last = 0;
	};

	private step(seconds: number): boolean {
		const { view } = this;
		if (!view) return false;
		let moving = false;
		if (this.swing < SWAY_SECONDS) {
			this.swing += seconds;
			moving = true;
		}
		const share = this.still.matches ? 1 : 1 - Math.exp(-SETTLE * seconds);
		for (const [url, strand] of this.strands) {
			const { bead } = strand;
			if (strand.grown < 1) {
				strand.grown = this.still.matches ? 1 : Math.min(1, strand.grown + seconds / GROW_SECONDS);
				moving = true;
			}
			for (const key of ["x", "y", "lane", "top", "exit"] as const) {
				const rest = bead[key] - strand[key];
				if (Math.abs(rest) < 0.2) strand[key] = bead[key];
				else {
					strand[key] += rest * share;
					moving = true;
				}
			}
			const node = this.nodeOf(url);
			if (!node) continue;
			node.style.translate = `${strand.x * view.scale}px ${strand.y * view.scale}px`;
			node.style.opacity = strand.grown < 1 ? String(Math.max(0, strand.grown * 4 - 3)) : "";
		}
		return moving;
	}

	private draw() {
		const { context, canvas, viewport, view, colours } = this;
		if (!context || !view) return;
		const { clientWidth: width, clientHeight: height, scrollLeft, scrollTop } = viewport;
		const density = Math.min(devicePixelRatio || 1, 2);
		if (
			canvas.width !== Math.round(width * density) ||
			canvas.height !== Math.round(height * density)
		) {
			canvas.width = Math.round(width * density);
			canvas.height = Math.round(height * density);
		}
		context.setTransform(density, 0, 0, density, 0, 0);
		context.clearRect(0, 0, width, height);
		context.lineCap = "round";
		if (view.backlog) this.fringe(context, width, view);

		const { scale, route } = view;
		context.translate(-scrollLeft, -scrollTop);
		context.scale(scale, scale);
		const from = scrollTop / scale;
		const to = (scrollTop + height) / scale;
		const sway =
			this.swing < SWAY_SECONDS ? Math.sin(this.swing * 9) * Math.exp(-this.swing * 3.4) * 5 : 0;

		// One path per colour keeps 200 strands at a handful of draw calls.
		const plain = new Path2D();
		const deep = new Path2D();
		const tips = new Path2D();
		const routed = new Path2D();
		const root = view.map.beads[0];
		for (const strand of this.strands.values()) {
			const { bead } = strand;
			const parent = bead.parent && this.strands.get(bead.parent.result.url);
			// Skip what is entirely above or below the visible part.
			if (strand.y < from || (parent ? parent.y : strand.top) > to) continue;
			const { url } = bead.result;
			if (strand.grown < 1) {
				this.growing(context, strand, parent, sway);
				continue;
			}
			const path = route.has(url) ? routed : bead.result.depth > 1 ? deep : plain;
			trace(path, strand, parent, sway);
			if (bead.result.outcome === "success" && !route.has(url)) tip(tips, strand);
		}
		if (root) {
			// The mane itself: from the singer above the stage down to the start page.
			const x = (view.entry + scrollLeft) / scale;
			for (let i = -4; i <= 4; i++) {
				const path = i % 2 ? deep : plain;
				path.moveTo(x + i * 3.4, 0);
				path.bezierCurveTo(
					x + i * 5 + sway,
					root.y * 0.55,
					root.x + i * 3,
					root.y * 0.4,
					root.x + i * 0.4,
					root.y - 6,
				);
			}
		}
		context.lineWidth = 1.15;
		context.strokeStyle = colours.deep;
		context.stroke(deep);
		context.strokeStyle = colours.base;
		context.stroke(plain);
		context.lineWidth = 2.2;
		context.strokeStyle = colours.tip;
		context.stroke(tips);
		context.lineWidth = 2.6;
		context.strokeStyle = colours.route;
		context.stroke(routed);
	}

	/** Work without a page yet hangs from the edge of the stage: one short hair per waiting URL. */
	private fringe(context: CanvasRenderingContext2D, width: number, view: StageView) {
		const { waiting, active } = view.backlog as Backlog;
		const hairs = Math.min(MAX_FRINGE, waiting);
		const place = (index: number) => ((index * 0.6180339887) % 1) * width;
		const loose = new Path2D();
		for (let i = 0; i < hairs; i++) {
			const x = place(i + 1);
			const length = 9 + spread(i) * 13;
			loose.moveTo(x, 0);
			loose.quadraticCurveTo(x + 1, length * 0.6, x + (spread(i + 7) - 0.5) * 9, length);
		}
		context.lineWidth = 1.5;
		context.strokeStyle = this.colours.loose;
		context.stroke(loose);
		const flying = new Path2D();
		for (let i = 0; i < active; i++) {
			const x = place(i * 7 + 3);
			const length = 30 + spread(i + 3) * 14;
			flying.moveTo(x, 0);
			flying.quadraticCurveTo(x + 2, length * 0.6, x + (spread(i + 1) - 0.5) * 12, length);
		}
		context.lineWidth = 2.4;
		context.strokeStyle = this.colours.tip;
		context.stroke(flying);
	}

	private growing(
		context: CanvasRenderingContext2D,
		strand: Strand,
		parent: Strand | undefined,
		sway: number,
	) {
		const path = new Path2D();
		trace(path, strand, parent, sway);
		const length =
			Math.hypot(strand.x - (parent?.x ?? strand.lane), strand.y - (parent?.y ?? strand.top)) *
				1.25 +
			24;
		const reach = strand.grown * (2 - strand.grown) * length;
		context.setLineDash([reach, length * 2]);
		context.lineWidth = 1.6;
		context.strokeStyle = this.colours.base;
		context.stroke(path);
		// The lit end runs ahead of the strand that follows it.
		context.setLineDash([26, length * 2]);
		context.lineDashOffset = -Math.max(0, reach - 26);
		context.lineWidth = 3.4;
		context.strokeStyle = this.colours.route;
		context.stroke(path);
		context.setLineDash([]);
		context.lineDashOffset = 0;
	}
}

function trace(path: Path2D, strand: Strand, parent: Strand | undefined, sway: number) {
	const { x, y, lane, top, exit } = strand;
	const broken = strand.bead.result.outcome === "failure";
	if (parent) {
		path.moveTo(parent.x, parent.y);
		let sx = parent.x;
		let sy = parent.y;
		if (exit - parent.y > 24) {
			// Run down beside the parent's own lock before crossing to the next depth.
			sx = parent.x - 9;
			path.quadraticCurveTo(sx, parent.y, sx, parent.y + 10);
			path.lineTo(sx, exit);
			sy = exit;
		}
		const drop = top - sy;
		path.bezierCurveTo(sx + sway, sy + drop * 0.62, lane + sway, top - drop * 0.55, lane, top);
	} else {
		path.moveTo(lane, top + 6);
	}
	if (broken) {
		// Snapped: it stops short of its page and springs back.
		path.lineTo(lane, y - 17);
		path.quadraticCurveTo(lane, y - 10, lane - 5, y - 11);
		return;
	}
	path.lineTo(lane, Math.max(top, y - 11));
	path.quadraticCurveTo(lane, y, Math.min(x - 5, lane + 9), y);
	path.lineTo(x - 5, y);
}

function tip(path: Path2D, { x, y, lane }: Strand) {
	path.moveTo(lane + 1.6, y - 4);
	path.quadraticCurveTo(lane + 3, y, Math.min(x - 5, lane + 9), y);
	path.lineTo(x - 5, y);
}
