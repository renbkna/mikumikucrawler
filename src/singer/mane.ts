import { clamp, lerp, type Point } from "./geometry";

/** A point of a mane curve: position from the spool, and half the thickness of the bundle there. */
export type ManeKnot = readonly [x: number, y: number, half: number];

/** Curves the mane relaxes to, drawn for a mane that sweeps to the right. Physics carries it between them. */
export const maneShapes = {
	/** Rises from the spool, turns over and falls behind her, past the boots. */
	fall: [
		[0, 0, 15],
		[40, -44, 26],
		[98, -40, 38],
		[142, 34, 46],
		[160, 150, 50],
		[156, 270, 52],
		[176, 390, 54],
		[230, 480, 50],
		[310, 530, 44],
	],
	/** Streams away level, as in a strong wind from the front. */
	blown: [
		[0, 0, 15],
		[62, -30, 30],
		[140, -38, 42],
		[230, -18, 50],
		[326, 14, 56],
		[424, 20, 62],
		[520, -8, 66],
		[612, -30, 70],
		[700, -14, 74],
	],
	/** Lifts and hangs in the air, before the beam. */
	risen: [
		[0, 0, 15],
		[36, -70, 30],
		[80, -146, 44],
		[116, -226, 52],
		[176, -296, 56],
		[258, -330, 58],
		[340, -312, 60],
		[414, -266, 58],
		[492, -254, 52],
	],
} as const satisfies Record<string, readonly ManeKnot[]>;

export const NODES = 22;
const LOCKS = 11;
const STEP = 1 / 60;

export interface Lock {
	/** Position across the bundle, from -1 (inner edge) to 1 (outer edge). */
	readonly side: number;
	/** How far along the curve this lock reaches, so the tail thins out lock by lock. */
	readonly reach: number;
	readonly phase: number;
	/** Half its thickness at every node. */
	readonly half: Float32Array;
	readonly x: Float32Array;
	readonly y: Float32Array;
	readonly px: Float32Array;
	readonly py: Float32Array;
}

function sample(shape: readonly ManeKnot[], t: number): ManeKnot {
	const at = clamp(t) * (shape.length - 1);
	const index = Math.min(shape.length - 2, Math.floor(at));
	const a = shape[Math.max(0, index - 1)] as ManeKnot;
	const b = shape[index] as ManeKnot;
	const c = shape[index + 1] as ManeKnot;
	const d = shape[Math.min(shape.length - 1, index + 2)] as ManeKnot;
	const f = at - index;
	const cubic = (p: number, q: number, r: number, s: number) =>
		q + 0.5 * f * (r - p + f * (2 * p - 5 * q + 4 * r - s + f * (3 * (q - r) + s - p)));
	return [
		cubic(a[0], b[0], c[0], d[0]),
		cubic(a[1], b[1], c[1], d[1]),
		cubic(a[2], b[2], c[2], d[2]),
	];
}

/** A repeatable spread, so the same singer has the same hair in every scene and test. */
const spread = (seed: number) => {
	const value = Math.sin(seed * 127.1) * 43758.5453;
	return value - Math.floor(value);
};

export interface ManeForce {
	anchor: Point;
	/** Turns the resting curve with the head. */
	angle: number;
	/** 1 sweeps to screen right, -1 to the left. */
	side: 1 | -1;
	shape: readonly ManeKnot[];
	/** 0 keeps the curve still. 1 is a stage fan. */
	wind: number;
}

/** Guided strands: each node is a verlet particle pulled towards a drawn curve and held at its length. */
export class Mane {
	readonly locks: readonly Lock[] = Array.from({ length: LOCKS }, (_, index) => {
		const side = (index / (LOCKS - 1)) * 2 - 1;
		return {
			side,
			reach: 0.8 + 0.2 * spread(index + 5) - 0.1 * Math.abs(side),
			phase: spread(index + 29) * Math.PI * 2,
			half: new Float32Array(NODES),
			x: new Float32Array(NODES),
			y: new Float32Array(NODES),
			px: new Float32Array(NODES),
			py: new Float32Array(NODES),
		};
	});
	private readonly restX = new Float32Array(NODES);
	private readonly restY = new Float32Array(NODES);
	private time = 0;
	private carry = 0;
	private settled = false;

	/** Fills the scratch arrays with the resting place of every node of one lock. */
	private rest(lock: Lock, { anchor, angle, side, shape }: ManeForce) {
		for (let i = 0; i < NODES; i++) {
			const t = i / (NODES - 1);
			const along = t * lock.reach;
			const [x, y, half] = sample(shape, along);
			const [ax, ay] = sample(shape, Math.min(1, along + 0.02));
			const [bx, by] = sample(shape, Math.max(0, along - 0.02));
			const length = Math.hypot(ax - bx, ay - by) || 1;
			// The bundle is one mass until its last third, then every lock goes its own way.
			const loose = clamp((along - 0.62) / 0.38);
			const across =
				half * (lock.side * (0.82 + loose * 0.7) + Math.sin(along * 9 + lock.phase) * 0.3 * loose);
			const px = (x - ((ay - by) / length) * across) * side;
			const py = y + ((ax - bx) / length) * across;
			const turn = angle * Math.max(0, 1 - t * 1.6);
			this.restX[i] = anchor[0] + px * Math.cos(turn) - py * Math.sin(turn);
			this.restY[i] = anchor[1] + px * Math.sin(turn) + py * Math.cos(turn);
			const taper = 1 - clamp((t - 0.5) / 0.5) ** 1.5;
			const target = half * 0.27 * lerp(0.55, 1, clamp(t * 5)) * taper;
			lock.half[i] = target;
		}
	}

	/** Places every strand on its curve, without a transition. */
	settle(force: ManeForce) {
		for (const lock of this.locks) {
			this.rest(lock, force);
			lock.x.set(this.restX);
			lock.px.set(this.restX);
			lock.y.set(this.restY);
			lock.py.set(this.restY);
		}
		this.settled = true;
	}

	/** An impulse, strongest at the ends. */
	push(x: number, y: number) {
		for (const lock of this.locks)
			for (let i = 1; i < NODES; i++) {
				const weight = i / NODES;
				lock.px[i] = (lock.px[i] as number) - x * weight;
				lock.py[i] = (lock.py[i] as number) - y * weight;
			}
	}

	/** Moves the strands and returns how far the fastest node travelled in the last step. */
	advance(seconds: number, force: ManeForce): number {
		if (!this.settled) this.settle(force);
		// A fixed step keeps the motion the same on a 60 Hz and a 144 Hz screen.
		this.carry = Math.min(this.carry + seconds, STEP * 5);
		while (this.carry >= STEP) {
			this.carry -= STEP;
			this.time += STEP;
			for (const lock of this.locks) this.step(lock, force);
		}
		let fastest = 0;
		for (const { x, y, px, py } of this.locks)
			for (let i = 1; i < NODES; i++)
				fastest = Math.max(
					fastest,
					Math.abs((x[i] as number) - (px[i] as number)) +
						Math.abs((y[i] as number) - (py[i] as number)),
				);
		return fastest;
	}

	private step(lock: Lock, force: ManeForce) {
		this.rest(lock, force);
		const { restX, restY } = this;
		const { x, y, px, py } = lock;
		for (let i = 1; i < NODES; i++) {
			const t = i / (NODES - 1);
			const cx = x[i] as number;
			const cy = y[i] as number;
			const pull = lerp(0.22, 0.014, Math.sqrt(t));
			const gust =
				force.wind *
				t *
				(0.42 * Math.sin(this.time * 2.3 - t * 5 + lock.phase * 0.35) +
					0.2 * Math.sin(this.time * 5.1 - t * 9 + lock.phase));
			x[i] =
				cx +
				(cx - (px[i] as number)) * 0.94 +
				((restX[i] as number) - cx) * pull +
				gust * force.side;
			y[i] = cy + (cy - (py[i] as number)) * 0.94 + ((restY[i] as number) - cy) * pull + gust * 0.8;
			px[i] = cx;
			py[i] = cy;
		}
		x[0] = px[0] = restX[0] as number;
		y[0] = py[0] = restY[0] as number;
		for (let pass = 0; pass < 3; pass++)
			for (let i = 1; i < NODES; i++) {
				const wanted = Math.hypot(
					(restX[i] as number) - (restX[i - 1] as number),
					(restY[i] as number) - (restY[i - 1] as number),
				);
				const dx = (x[i] as number) - (x[i - 1] as number);
				const dy = (y[i] as number) - (y[i - 1] as number);
				const length = Math.hypot(dx, dy) || 1;
				const error = (length - wanted) / length;
				const share = i === 1 ? 1 : 0.62;
				x[i] = (x[i] as number) - dx * error * share;
				y[i] = (y[i] as number) - dy * error * share;
				if (i > 1) {
					x[i - 1] = (x[i - 1] as number) + dx * error * (1 - share);
					y[i - 1] = (y[i - 1] as number) + dy * error * (1 - share);
				}
			}
	}
}
