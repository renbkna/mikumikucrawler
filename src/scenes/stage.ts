export interface Scene<State> {
	/** Receives what the page knows. Called before the first frame and after every change. */
	update(state: State): void;
	resize(width: number, height: number): void;
	/** Moves by `seconds`. Returns false when everything rests, so drawing can stop. */
	advance(seconds: number): boolean;
	draw(context: CanvasRenderingContext2D): void;
}
export type CreateScene<State> = (canvas: HTMLCanvasElement) => Scene<State>;

/** A frame that takes longer than this leaves no room for the page itself at 60 Hz. */
const BUDGET_MS = 11;
const DENSITIES = [2, 1.5, 1] as const;

/**
 * Runs one scene on one canvas. It draws only while the scene moves and the page is visible, and it
 * lowers its own resolution when drawing keeps missing the budget.
 */
export class Stage<State> {
	private readonly scene: Scene<State>;
	private readonly context: CanvasRenderingContext2D;
	private readonly still = matchMedia("(prefers-reduced-motion: reduce)");
	private readonly observer = new ResizeObserver(() => this.measure());
	private frame = 0;
	private last = 0;
	private level = 0;
	private cost = 0;

	constructor(
		private readonly canvas: HTMLCanvasElement,
		create: CreateScene<State>,
		state: State,
	) {
		const context = canvas.getContext("2d");
		if (!context) throw new Error("This browser has no 2D canvas");
		this.context = context;
		this.scene = create(canvas);
		this.scene.update(state);
		this.measure();
		this.observer.observe(canvas);
		this.still.addEventListener("change", this.wake);
		canvas.addEventListener("stagewake", this.wake);
	}

	dispose() {
		cancelAnimationFrame(this.frame);
		this.observer.disconnect();
		this.still.removeEventListener("change", this.wake);
		this.canvas.removeEventListener("stagewake", this.wake);
		// Frees the backing store at once instead of at the next garbage collection.
		this.canvas.width = this.canvas.height = 0;
	}

	update(state: State) {
		this.scene.update(state);
		this.wake();
	}

	private readonly wake = () => {
		if (!this.frame) this.frame = requestAnimationFrame(this.tick);
	};

	private measure() {
		const { clientWidth, clientHeight } = this.canvas;
		if (!clientWidth || !clientHeight) return;
		this.scene.resize(clientWidth, clientHeight);
		this.wake();
	}

	private readonly tick = (now: number) => {
		this.frame = 0;
		const seconds = this.last ? Math.min(0.1, (now - this.last) / 1000) : 1 / 60;
		this.last = now;
		let moving: boolean;
		if (this.still.matches) {
			// Reduced motion: run to the resting pose out of sight and show only that.
			for (let i = 0; i < 240 && this.scene.advance(1 / 30); i++);
			moving = false;
		} else moving = this.scene.advance(seconds);
		this.paint();
		if (moving) this.wake();
		else this.last = 0;
	};

	private paint() {
		const { canvas, context } = this;
		const { clientWidth, clientHeight } = canvas;
		const density = Math.min(devicePixelRatio || 1, DENSITIES[this.level] ?? 1);
		const width = Math.round(clientWidth * density);
		const height = Math.round(clientHeight * density);
		if (canvas.width !== width || canvas.height !== height) {
			canvas.width = width;
			canvas.height = height;
		}
		context.setTransform(density, 0, 0, density, 0, 0);
		context.clearRect(0, 0, clientWidth, clientHeight);
		const started = performance.now();
		this.scene.draw(context);
		this.cost += (performance.now() - started - this.cost) * 0.08;
		if (this.cost > BUDGET_MS && this.level < DENSITIES.length - 1) {
			this.level++;
			this.cost = 0;
		}
	}
}
