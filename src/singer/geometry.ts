export type Point = readonly [x: number, y: number];
/** A curve point. `true` marks a hard corner, such as the tip of a lock of hair. */
export type Knot = readonly [x: number, y: number, corner?: boolean | undefined];

export const lerp = (from: number, to: number, t: number) => from + (to - from) * t;
export const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value));
export const ease = (t: number) => t * t * (3 - 2 * t);
export const mix = (from: Point, to: Point, t: number): Point => [
	lerp(from[0], to[0], t),
	lerp(from[1], to[1], t),
];
/** A point at `length` from the origin. Angle 0 hangs straight down, positive turns to screen right. */
export const polar = (origin: Point, angle: number, length: number): Point => [
	origin[0] + Math.sin(angle) * length,
	origin[1] + Math.cos(angle) * length,
];

/** A smooth path through every knot. Handles stay within a third of each segment, so it never overshoots. */
export function spline(knots: readonly Knot[], closed = true, path = new Path2D()): Path2D {
	const count = knots.length;
	const at = (index: number) => knots[(index + count) % count] as Knot;
	const handle = (index: number, toward: number): Point => {
		const [x, y, corner] = at(index);
		const next = at(toward);
		if (corner || (!closed && (index === 0 || index === count - 1)))
			return [lerp(x, next[0], 1 / 3), lerp(y, next[1], 1 / 3)];
		const before = at(index - 1);
		const after = at(index + 1);
		const tx = after[0] - before[0];
		const ty = after[1] - before[1];
		const reach = Math.hypot(next[0] - x, next[1] - y) / (3 * (Math.hypot(tx, ty) || 1));
		const direction = toward > index ? reach : -reach;
		return [x + tx * direction, y + ty * direction];
	};
	const first = at(0);
	path.moveTo(first[0], first[1]);
	for (let i = 0; i < (closed ? count : count - 1); i++) {
		const [ax, ay] = handle(i, i + 1);
		const [bx, by] = handle(i + 1, i);
		const [x, y] = at(i + 1);
		path.bezierCurveTo(ax, ay, bx, by, x, y);
	}
	if (closed) path.closePath();
	return path;
}

/** The outline of a ribbon along `points`, `width(t)` wide on each side of the spine. */
export function ribbon(points: readonly Point[], width: (t: number) => number): Path2D {
	const left: Knot[] = [];
	const right: Knot[] = [];
	const last = points.length - 1;
	for (let i = 0; i < last; i++) {
		const [x, y] = points[i] as Point;
		const [ax, ay] = points[Math.max(0, i - 1)] as Point;
		const [bx, by] = points[i + 1] as Point;
		const length = Math.hypot(bx - ax, by - ay) || 1;
		const half = width(i / last);
		const nx = (-(by - ay) / length) * half;
		const ny = ((bx - ax) / length) * half;
		left.push([x + nx, y + ny, i === 0]);
		right.unshift([x - nx, y - ny, i === 0]);
	}
	const tip = points[last] as Point;
	return spline([...left, [tip[0], tip[1], true], ...right]);
}
