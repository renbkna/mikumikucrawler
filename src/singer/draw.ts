import { clamp, type Knot, lerp, mix, type Point, polar, ribbon, spline } from "./geometry";
import { type Lock, type Mane, NODES } from "./mane";
import type { Arm, Face, Leg, Pose } from "./pose";

/** Each material has a lit and a shaded colour. A scene relights her by changing these and the direction. */
export interface Light {
	/** Unit direction the light comes from, in screen space. */
	from: Point;
	skin: string;
	skinShade: string;
	hair: string;
	hairShade: string;
	hairShine: string;
	coat: string;
	coatShade: string;
	lining: string;
	liningShade: string;
	tights: string;
	tightsShine: string;
	metal: string;
	line: string;
	iris: string;
	irisDeep: string;
	eyeWhite: string;
	mouth: string;
	tongue: string;
	/** An edge light from behind. */
	rim: string | null;
}

export const daylight: Light = {
	from: [-0.6, -0.8],
	skin: "#ffe0cc",
	skinShade: "#ffad88",
	hair: "#17121f",
	hairShade: "#17121f",
	hairShine: "#4a4f92",
	coat: "#ffffff",
	coatShade: "#cdd1ee",
	lining: "#f2571c",
	liningShade: "#b8330a",
	tights: "#2c2745",
	tightsShine: "#4a4f92",
	metal: "#ffffff",
	line: "#17121f",
	iris: "#ffb51f",
	irisDeep: "#d36000",
	eyeWhite: "#ffffff",
	mouth: "#7c1420",
	tongue: "#ff7462",
	rim: null,
};

type Context = CanvasRenderingContext2D;

export class Painter {
	constructor(
		readonly ctx: Context,
		readonly light: Light,
	) {}

	fill(path: Path2D, colour: string) {
		this.ctx.fillStyle = colour;
		this.ctx.fill(path);
	}

	stroke(path: Path2D, colour: string, width: number) {
		this.ctx.strokeStyle = colour;
		this.ctx.lineWidth = width;
		this.ctx.stroke(path);
	}

	/**
	 * One hard-edged shadow: the lit shape slides `depth` towards the light inside its own outline.
	 * A back light adds a crescent of `rim` width on the edge that faces it.
	 */
	form(path: Path2D, lit: string, shade: string, depth: number, rim = 0) {
		const { ctx, light } = this;
		const [lx, ly] = light.from;
		ctx.save();
		ctx.clip(path);
		if (light.rim && rim) {
			this.fill(path, light.rim);
			ctx.translate(-lx * rim, -ly * rim);
			ctx.clip(path);
			ctx.translate(lx * rim, ly * rim);
		}
		this.fill(path, shade);
		if (depth) {
			ctx.translate(lx * depth, ly * depth);
			this.fill(path, lit);
		}
		ctx.restore();
	}

	inside(path: Path2D, draw: () => void) {
		this.ctx.save();
		this.ctx.clip(path);
		draw();
		this.ctx.restore();
	}
}

/** Maps the front view of the head onto a turning ellipsoid, so features foreshorten by themselves. */
function headMap(yaw: number, pitch: number) {
	const RADIUS = 54;
	return (u: number, v: number, lift = 0): Point => {
		const depth = Math.sqrt(Math.max(0, 1 - (u * u) / (RADIUS * RADIUS) - (v * v) / 9000));
		const z = depth * 42 + lift;
		return [u * Math.cos(yaw) + z * Math.sin(yaw), v * Math.cos(pitch) + z * Math.sin(pitch) * 0.8];
	};
}
type HeadMap = ReturnType<typeof headMap>;

const mapped = (map: HeadMap, knots: readonly Knot[], lift = 0): Knot[] =>
	knots.map(([u, v, corner]) => {
		const [x, y] = map(u, v, lift);
		return [x, y, corner ?? false];
	});
/** Hair is a round shell over the head. Turning it slides the cut edges, while its outline stays put. */
const SHELL = 55;
const shellMap =
	(yaw: number, map: HeadMap): HeadMap =>
	(u, v) => {
		const angle = clamp(Math.asin(clamp(u / SHELL, -1, 1)) + yaw, -Math.PI / 2, Math.PI / 2);
		return [SHELL * Math.sin(angle), map(0, v, -20)[1]];
	};

// The face outline cannot come from the ellipsoid: a jaw turns into a cheek line. Two drawn views blend.
const FRONT: readonly Knot[] = [
	[-42, -30],
	[-42, 2],
	[-38, 24],
	[-24, 44],
	[-6, 55],
	[6, 55],
	[24, 44],
	[38, 24],
	[42, 2],
	[42, -30],
	[0, -60],
];
const TURNED: readonly Knot[] = [
	[-38, -30],
	[-37, 4],
	[-31, 27],
	[-13, 45],
	[9, 56],
	[20, 54],
	[33, 41],
	[42, 23],
	[43, 0],
	[46, -30],
	[4, -60],
];

function faceOutline(yaw: number, pitch: number): Knot[] {
	const turn = clamp(Math.abs(yaw) / 0.6);
	const side = yaw < 0 ? -1 : 1;
	const drop = pitch * 12;
	return FRONT.map(([x, y], i) => {
		// A turn to the left is the right-hand view, mirrored knot for knot.
		const target = TURNED[side > 0 ? i : i === 10 ? 10 : 9 - i] as Knot;
		return [lerp(x, target[0] * side, turn), lerp(y, target[1], turn) + drop * (y > 0 ? 0.5 : 1)];
	});
}

function eye(p: Painter, map: HeadMap, side: 1 | -1, face: Face) {
	const { ctx, light } = p;
	const cx = 20.5 * side;
	const cy = 9;
	const open = clamp(face.eyes, 0, 1.3);
	const lower = 11.5 - face.squint * 6;
	const upper = lerp(lower - 1, -13.5, open);
	const at = (x: number, y: number, corner?: boolean): Knot => [cx + x * side, cy + y, corner];
	if (open < 0.12) {
		// Closed: a smile arches up, sleep hangs down.
		const bow = face.squint > 0.5 ? -8 : 6;
		const lid = spline(
			mapped(map, [
				at(-13, 5, true),
				at(-1, 5 + bow),
				at(14, 3, true),
				at(17, 1, true),
				at(13.5, 6.5, true),
				at(-1, 5 + bow + 4.2),
			]),
		);
		p.fill(lid, light.line);
		return;
	}
	const white = spline(
		mapped(map, [
			at(-12.5, 1.5, true),
			at(-7, upper + 1.5),
			at(3, upper),
			at(12, upper + 6),
			at(13.5, 0),
			at(8, lower),
			at(-6, lower - 0.3),
		]),
	);
	p.fill(white, light.eyeWhite);
	p.inside(white, () => {
		const ix = 0.5 + face.gazeX * 5.5;
		const iy = -0.5 + face.gazeY * 5;
		const size = face.iris;
		const oval = (rx: number, ry: number, dx = 0, dy = 0) =>
			spline(
				mapped(
					map,
					Array.from({ length: 8 }, (_, i) => {
						const a = (i / 8) * Math.PI * 2;
						return [
							cx + ix + dx + Math.cos(a) * rx * size,
							cy + iy + dy + Math.sin(a) * ry * size,
						] as Knot;
					}),
				),
			);
		p.fill(oval(9.6, 12.6), light.irisDeep);
		p.fill(oval(8.1, 9.6, 0, 2.6), light.iris);
		// Ring pupil: the end of a spool, seen straight on.
		p.fill(oval(5.2, 6.4, 0, 0.3), light.line);
		p.fill(oval(2.1, 2.7, 0, 0.3), light.iris);
		// The lid throws a hard shadow over the eyeball.
		ctx.globalAlpha = 0.3;
		const shadow = spline(
			mapped(map, [
				at(-16, upper - 4, true),
				at(16, upper - 2, true),
				at(15, upper + 9, true),
				at(2, upper + 5.5),
				at(-15, upper + 8, true),
			]),
		);
		p.fill(shadow, light.line);
		ctx.globalAlpha = 1;
		// One light source: both catchlights sit on the same side.
		p.fill(
			spline(
				mapped(map, [
					[cx + ix - 6.6, cy + iy - 7.4, true],
					[cx + ix - 0.6, cy + iy - 8.6, true],
					[cx + ix - 1.8, cy + iy - 2.6, true],
					[cx + ix - 6.2, cy + iy - 1.8, true],
				]),
			),
			light.eyeWhite,
		);
		p.fill(oval(1.5, 1.7, 4.2, 6), light.eyeWhite);
	});
	// Upper lash: heavy, swelling to a cut outer corner.
	const lash = spline(
		mapped(map, [
			at(-14, 2.5, true),
			at(-8, upper - 0.6),
			at(3, upper - 3.6),
			at(12, upper + 1.4),
			at(19.5, upper + 5.6, true),
			at(15.6, upper + 9.2),
			at(14.8, upper + 14.5, true),
			at(11.4, upper + 6.8),
			at(3, upper + 1.6),
			at(-7, upper + 2.6),
		]),
	);
	p.fill(lash, light.line);
	const crease = spline(
		mapped(map, [at(-7, upper - 5.4), at(3, upper - 7.8), at(12, upper - 3.6)]),
		false,
	);
	p.stroke(crease, light.skinShade, 1.5);
	const under = spline(
		mapped(map, [at(0, lower + 0.9), at(8, lower + 0.5), at(12.5, lower - 4)]),
		false,
	);
	p.stroke(under, light.line, 1.35);
}

function brow(p: Painter, map: HeadMap, side: 1 | -1, face: Face, colour: string) {
	const lift = -17 - face.browLift * 6;
	const tilt = face.browTilt * 7;
	const at = (x: number, y: number, corner?: boolean): Knot => [
		(20 + x) * side,
		lift + y + (x < 0 ? tilt : -tilt * 0.5) * (Math.abs(x) / 12),
		corner,
	];
	p.fill(
		spline(
			mapped(
				map,
				[at(-13, 1.4, true), at(0, -2.8), at(14, 1.6, true), at(1, 1.2), at(-12, 5.6, true)],
				4,
			),
		),
		colour,
	);
}

function mouth(p: Painter, map: HeadMap, face: Face) {
	const { light } = p;
	const y = 34;
	const half = 5 + face.mouthWide * 6.5;
	const corner = -face.smile * 3.6;
	const open = face.mouthOpen * 17;
	if (open < 1.6) {
		const line = spline(
			mapped(map, [
				[-half, y + corner],
				[-half * 0.35, y + face.smile * 1.6],
				[half * 0.35, y + face.smile * 1.6],
				[half, y + corner],
			]),
			false,
		);
		p.stroke(line, light.mouth, 2.3);
		p.stroke(
			spline(
				mapped(map, [
					[-3, y + 6.5],
					[3, y + 6.5],
				]),
				false,
			),
			light.skinShade,
			1.6,
		);
		return;
	}
	const shape = spline(
		mapped(map, [
			[-half, y + corner - open * 0.12, true],
			[0, y - open * 0.22 + face.smile * 1.4],
			[half, y + corner - open * 0.12, true],
			[half * 0.72, y + open * 0.55],
			[0, y + open * 0.86],
			[-half * 0.72, y + open * 0.55],
		]),
	);
	p.fill(shape, light.mouth);
	p.inside(shape, () => {
		p.fill(
			spline(
				mapped(map, [
					[-half * 0.8, y + open * 1.05],
					[-half * 0.35, y + open * 0.44],
					[half * 0.3, y + open * 0.42],
					[half * 0.8, y + open * 1.05],
				]),
			),
			light.tongue,
		);
		p.fill(
			spline(
				mapped(map, [
					[-half, y - open * 0.5, true],
					[half, y - open * 0.5, true],
					[half * 0.76, y + open * 0.02 + 1.2],
					[0, y + open * 0.02 + 2.6],
					[-half * 0.76, y + open * 0.02 + 1.2],
				]),
			),
			light.eyeWhite,
		);
	});
	p.stroke(shape, light.mouth, 2.6);
}

function face(p: Painter, pose: Pose, map: HeadMap) {
	const { ctx, light } = p;
	const outline = spline(faceOutline(pose.yaw, pose.pitch));
	p.form(outline, light.skin, light.skinShade, 5, 1.6);
	p.inside(outline, () => {
		// The fringe and the long side lock throw one cut shadow.
		const cast = spline(
			mapped(map, [
				[-46, -64, true],
				[46, -64, true],
				[46, 6, true],
				[36, -2, true],
				[18, -6],
				[2, -9, true],
				[-12, -12],
				[-34, -6, true],
				[-35, 30, true],
				[-46, 40, true],
			]),
		);
		p.fill(cast, light.skinShade);
		ctx.globalAlpha = pose.face.blush * 0.5;
		for (const side of [-1, 1]) {
			const [x, y] = map(29 * side, 25);
			ctx.beginPath();
			ctx.ellipse(x, y, 8.5 * Math.max(0.35, Math.cos(pose.yaw + side * 0.55)), 4.4, 0, 0, 7);
			ctx.fillStyle = light.tongue;
			ctx.fill();
		}
		ctx.globalAlpha = 1;
	});
	for (const side of [-1, 1] as const) {
		eye(p, map, side, pose.face);
		brow(p, map, side, pose.face, light.line);
	}
	// Stage paint under one eye: the marks that begin every address.
	const mark = (x: number, y: number) => map(x, y);
	for (const y of [26, 31]) {
		const [mx, my] = mark(-27.5, y);
		ctx.beginPath();
		ctx.arc(mx, my, 1.35, 0, 7);
		ctx.fillStyle = light.lining;
		ctx.fill();
	}
	for (const x of [-23.2, -18.8])
		p.stroke(
			spline(
				[mark(x - 1.4, 32.6), mark(x + 1.4, 24.4)].map(([a, b]) => [a, b] as Knot),
				false,
			),
			light.lining,
			1.7,
		);
	const side = pose.yaw < 0 ? -1 : 1;
	p.fill(
		spline(
			mapped(
				map,
				[
					[1.5 * side, 19, true],
					[4.6 * side, 24.6],
					[0.2 * side, 25.6, true],
				],
				7,
			),
		),
		light.skinShade,
	);
	mouth(p, map, pose.face);
}

/** The eight pins behind her head. They open with attention and fold with sleep. */
function pins(p: Painter, pose: Pose, map: HeadMap) {
	const { light } = p;
	const centre = map(0, -20, -46);
	for (let i = 0; i < 8; i++) {
		const angle = Math.PI + (i / 7 - 0.5) * lerp(0.5, 3.7, pose.pins);
		const length = 122 + (i % 2 ? 0 : 9);
		const at = (reach: number, half: number): Point => {
			const [x, y] = polar(centre, angle, reach);
			return [x + Math.cos(angle) * half, y - Math.sin(angle) * half];
		};
		const needle = (half: 1 | -1) => {
			const path = new Path2D();
			for (const [reach, width] of [
				[24, 0],
				[length, 0],
				[length - 5, 3],
				[30, 0.8],
			] as const) {
				const [x, y] = at(reach, width * half);
				path.lineTo(x, y);
			}
			path.closePath();
			return path;
		};
		p.fill(needle(1), light.metal);
		p.fill(needle(-1), light.coatShade);
	}
}

function backHair(p: Painter, yaw: number, shell: HeadMap) {
	const { light } = p;
	const turn = yaw * 9;
	const y = (v: number) => shell(0, v)[1];
	const shape = spline([
		[-55 - turn, y(-20)],
		[-46 - turn, y(-58)],
		[-turn * 0.6, y(-80)],
		[46 - turn, y(-58)],
		[55 - turn, y(-20)],
		[55 - turn, y(20)],
		[50 - turn, y(46), true],
		[20 - turn, y(52), true],
		[-24 - turn, y(66), true],
		[-56 - turn, y(74), true],
		[-57 - turn, y(28)],
	]);
	p.form(shape, light.hairShade, light.hairShade, 0, 1.8);
}

function frontHair(p: Painter, pose: Pose, map: HeadMap) {
	const { light } = p;
	const shell = shellMap(pose.yaw, map);
	const y = (v: number) => shell(0, v)[1];
	// Blunt fringe, cut on a slant, with three clean notches.
	// The left lock reaches the collar, the right one stops at the jaw.
	const shape = spline([
		[-54, y(12)],
		[-52, y(-30)],
		[-38, y(-67)],
		[0, y(-81)],
		[38, y(-67)],
		[52, y(-30)],
		[54, y(10)],
		[53, y(41), true],
		...mapped(shell, [
			[37, 45, true],
			[38, 10],
			[33, -8, true],
			[21, -6, true],
			[18, -15, true],
			[15.5, -7, true],
			[2, -9.5, true],
			[-1, -20, true],
			[-4, -10.5, true],
			[-17, -13, true],
			[-20, -22, true],
			[-23, -14, true],
			[-33, -15, true],
			[-36, 14],
			[-34, 76, true],
		]),
		[-54, y(80), true],
	]);
	p.form(shape, light.hair, light.hairShade, 5, 1.8);
	p.inside(shape, () => {
		// One arc of light, cut into slivers that follow the skull and break where the hair parts.
		for (let i = 0; i < 23; i++) {
			const u = lerp(-46, 47, i / 22);
			if (Math.abs(u + 7) < 3 || Math.abs(u - 19) < 3) continue;
			const top = -55 + (u * u) / 70 - (i % 3) * 1.6;
			const length = 13 + 5 * Math.cos(u / 30) + ((i * 7) % 5);
			p.fill(
				spline(
					mapped(shell, [
						[u - 1.5, top, true],
						[u + 1.5, top - 0.8, true],
						[u * 1.06, top + length, true],
					]),
				),
				light.hairShine,
			);
		}
		// Brows show through the fringe, drawn in its light, so her expression is never hidden.
		for (const side of [-1, 1] as const) brow(p, map, side, pose.face, light.hairShine);
	});
}

/** The thread spool that gathers the mane. */
export function spoolAt(pose: Pose, side: 1 | -1): Point {
	return headMap(pose.yaw, pose.pitch)(30 * side, -58, -34);
}
function spool(p: Painter, at: Point, side: 1 | -1) {
	const { ctx, light } = p;
	ctx.save();
	ctx.translate(at[0], at[1]);
	ctx.rotate(-0.72 * side);
	const thread = new Path2D();
	thread.rect(-15, -11, 30, 22);
	p.fill(thread, light.coat);
	p.inside(thread, () => {
		for (let y = -14; y < 14; y += 5.4)
			p.stroke(
				spline(
					[
						[-17, y],
						[17, y + 4],
					],
					false,
				),
				light.lining,
				2.2,
			);
	});
	for (const y of [-12, 12]) {
		const plate = new Path2D();
		plate.roundRect(-22, y - 3.6, 44, 7.2, 3);
		p.fill(plate, light.coat);
		const shade = new Path2D();
		shade.roundRect(-21, y + 0.4, 42, 3.2, 1.6);
		p.fill(shade, light.coatShade);
	}
	ctx.restore();
}

/** The outline of part of a lock, thinner towards both ends when it is a streak of light. */
function lockPath(
	lock: Lock,
	from: number,
	to: number,
	half: (index: number, t: number) => number,
) {
	const path = new Path2D();
	const { x, y } = lock;
	const side = (index: number, sign: 1 | -1): Point => {
		const before = Math.max(0, index - 1);
		const after = Math.min(NODES - 1, index + 1);
		const dx = (x[after] as number) - (x[before] as number);
		const dy = (y[after] as number) - (y[before] as number);
		const length = Math.hypot(dx, dy) || 1;
		const reach = half(index, (index - from) / (to - from)) * sign;
		return [
			(x[index] as number) - (dy / length) * reach,
			(y[index] as number) + (dx / length) * reach,
		];
	};
	const run = (points: Point[]) => {
		for (let i = 0; i < points.length - 1; i++) {
			const [ax, ay] = points[i] as Point;
			const [bx, by] = points[i + 1] as Point;
			path.quadraticCurveTo(ax, ay, (ax + bx) / 2, (ay + by) / 2);
		}
		const [lx, ly] = points[points.length - 1] as Point;
		path.lineTo(lx, ly);
	};
	const indices = Array.from({ length: to - from + 1 }, (_, i) => from + i);
	const near = indices.map((index) => side(index, 1));
	const far = indices.reverse().map((index) => side(index, -1));
	const [sx, sy] = near[0] as Point;
	path.moveTo(sx, sy);
	run(near);
	run(far);
	path.closePath();
	return path;
}

function mane(p: Painter, hair: Mane, tips: string | null) {
	const { light } = p;
	for (const lock of hair.locks) {
		const shape = lockPath(lock, 0, NODES - 1, (index) => lock.half[index] as number);
		if (light.rim) p.form(shape, light.hair, light.hairShade, 5, 1.6);
		else p.fill(shape, light.hair);
	}
	// Light lies along the locks in long cut slivers, never as an outline.
	for (const [index, from, to, width] of [
		[2, 3, 13, 0.16],
		[4, 5, 17, 0.24],
		[5, 2, 9, 0.12],
		[6, 7, 19, 0.17],
		[8, 4, 15, 0.26],
		[9, 9, 19, 0.14],
	] as const) {
		const lock = hair.locks[index] as Lock;
		p.fill(
			lockPath(
				lock,
				from,
				to,
				(node, t) => (lock.half[node] as number) * width * Math.sin(Math.PI * clamp(t)) ** 0.7,
			),
			light.hairShine,
		);
	}
	if (tips)
		for (const index of [1, 4, 7, 9]) {
			const lock = hair.locks[index] as Lock;
			p.fill(
				lockPath(lock, NODES - 5, NODES - 1, (node) => lock.half[node] as number),
				tips,
			);
		}
}

const HAND = {
	size: 1.22,
	finger: [15, 19, 21, 19.5, 15.5],
	width: [6.6, 6.2, 6.4, 6.1, 5.4],
} as const;

/** A hand seen from the palm side. `side` 1 puts the thumb on the screen right of an upright hand. */
function hand(p: Painter, at: Point, angle: number, arm: Arm, side: 1 | -1) {
	const { ctx, light } = p;
	ctx.save();
	ctx.translate(at[0], at[1]);
	// Drawn pointing up, so counting reads the way it is posed.
	ctx.rotate(Math.PI - angle);
	ctx.scale(side * HAND.size, HAND.size);
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	const palm = spline([
		[-9.5, 2, true],
		[-12, -8],
		[-11, -19],
		[0, -21.5],
		[10, -19],
		[11, -8],
		[8.5, 2, true],
	]);
	const digit = (index: number, base: Point, angleOut: number) => {
		const curl = arm.fingers[index] as number;
		const length = HAND.finger[index] as number;
		const width = HAND.width[index] as number;
		const up = Math.PI + angleOut;
		// A curling finger shortens towards the viewer, then folds back over the palm.
		const first = polar(base, up, length * 0.5 * lerp(1, 0.55, curl));
		const second = polar(first, up, length * 0.58 * lerp(1, -0.75, curl));
		const path = new Path2D();
		path.moveTo(base[0], base[1]);
		path.lineTo(first[0], first[1]);
		path.lineTo(second[0], second[1]);
		return { path, width: width * lerp(1, 1.12, curl), curl };
	};
	const row = [1, 2, 3, 4].map((index) =>
		digit(
			index,
			[lerp(8, -9, (index - 1) / 3), -18 + Math.abs(index - 2) * 0.9],
			(index - 2.35) * (0.05 + arm.fan),
		),
	);
	const thumbCurl = arm.fingers[0];
	const thumb = new Path2D();
	const root: Point = [8.5, -5];
	const knuckle: Point = mix([17.5, -13], [11, -13], thumbCurl);
	const end: Point = mix([23, -22.5], [-1.5, -13.5], thumbCurl);
	thumb.moveTo(root[0], root[1]);
	thumb.quadraticCurveTo(knuckle[0], knuckle[1], end[0], end[1]);
	const outline = 2.6;
	const limb = (path: Path2D, width: number, colour: string) => p.stroke(path, colour, width);
	// Straight fingers sit behind the palm, folded ones lie over it.
	const back = row.filter(({ curl }) => curl < 0.6);
	const front = row.filter(({ curl }) => curl >= 0.6);
	for (const { path, width } of back) limb(path, width + outline, light.line);
	p.stroke(palm, light.line, outline);
	p.fill(palm, light.skin);
	for (const { path, width } of back) limb(path, width, light.skin);
	for (const { path, width } of front) {
		limb(path, width + outline, light.line);
		limb(path, width, light.skin);
	}
	limb(thumb, 7 + outline, light.line);
	limb(thumb, 7, light.skin);
	// The heel of the hand turns away from the light. A knitted band hides where it meets the arm.
	p.inside(palm, () =>
		p.fill(
			spline([
				[-14, 4, true],
				[-14, -8, true],
				[-2, -4],
				[14, -6, true],
				[14, 4, true],
			]),
			light.skinShade,
		),
	);
	const band = new Path2D();
	band.roundRect(-10.5, -4, 21, 9, 3);
	p.form(band, light.tights, light.line, 3, 1);
	ctx.restore();
}

function microphone(p: Painter, at: Point, angle: number, side: 1 | -1) {
	const { ctx, light } = p;
	ctx.save();
	ctx.translate(at[0], at[1]);
	ctx.rotate(Math.PI - angle);
	ctx.scale(side, 1);
	ctx.translate(-1, -13);
	ctx.rotate(1.25);
	const body = spline([
		[-4, 24, true],
		[-6.4, -14, true],
		[6.4, -14, true],
		[4, 24, true],
	]);
	p.fill(body, light.line);
	const grille = new Path2D();
	grille.arc(0, -26, 12.5, 0, 7);
	p.fill(grille, light.coat);
	p.inside(grille, () => {
		ctx.lineWidth = 1.3;
		ctx.strokeStyle = light.line;
		ctx.beginPath();
		for (let i = -3; i <= 3; i++) {
			ctx.moveTo(i * 5 - 14, -40);
			ctx.lineTo(i * 5 + 14, -12);
			ctx.moveTo(i * 5 + 14, -40);
			ctx.lineTo(i * 5 - 14, -12);
		}
		ctx.stroke();
		ctx.fillStyle = light.line;
		ctx.fillRect(-14, -27.5, 28, 3.4);
	});
	const ring = new Path2D();
	ring.roundRect(-8.5, -17, 17, 5.5, 1.5);
	p.fill(ring, light.lining);
	ctx.restore();
}

const UPPER = 62;
const LOWER = 66;

/** Undersleeve, hand and one wide hanging sleeve. The mouth always falls towards the floor. */
function armPieces(shoulder: Point, arm: Arm, side: 1 | -1, sway: number) {
	const elbow = polar(shoulder, arm.shoulder * side, UPPER);
	const wrist = polar(elbow, arm.elbow * side, LOWER);
	const raised = clamp(-Math.cos(arm.elbow));
	const level = Math.abs(Math.sin(arm.elbow));
	const along: Point = [(wrist[0] - elbow[0]) / LOWER, (wrist[1] - elbow[1]) / LOWER];
	const across: Point = [-along[1], along[0]];
	const down = across[1] > 0 || (across[1] === 0 && side > 0) ? 1 : -1;
	// Cloth slides towards the elbow when the arm goes up.
	const cuff = mix(elbow, wrist, 0.9 - 0.42 * raised);
	const reach = (amount: number, forward: number, drop: number): Point => [
		cuff[0] + across[0] * amount * down + along[0] * forward,
		cuff[1] + across[1] * amount * down + along[1] * forward + drop,
	];
	const top = reach(-17, 3, 0);
	const hang = reach(27, -4, 46 * level + 12 * raised);
	const low: Point = [hang[0] + sway, hang[1]];
	const bulge = (amount: number): Point => [
		(top[0] + low[0]) / 2 + along[0] * amount,
		(top[1] + low[1]) / 2 + along[1] * amount,
	];
	const cos = Math.cos(arm.shoulder * side);
	const sin = Math.sin(arm.shoulder * side);
	const outer: Point = [shoulder[0] + cos * 15 * side, shoulder[1] - sin * 15 * side - 3];
	const inner: Point = [shoulder[0] - cos * 20 * side, shoulder[1] + sin * 20 * side + 8];
	const bend = (arm.shoulder + (arm.elbow - arm.shoulder) / 2) * side;
	const elbowOut: Point = [
		elbow[0] + Math.cos(bend) * 19 * side,
		elbow[1] - Math.sin(bend) * 19 * side,
	];
	const elbowIn: Point = [
		elbow[0] - Math.cos(bend) * 21 * side,
		elbow[1] + Math.sin(bend) * 21 * side,
	];
	// The elbow point nearer to the top corner of the mouth belongs to the upper seam.
	const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
	const outside = distance(elbowOut, top) < distance(elbowIn, top);
	const seam = outside ? [outer, elbowOut, elbowIn, inner] : [inner, elbowIn, elbowOut, outer];
	const [upperStart, upperElbow, lowerElbow, lowerStart] = seam as [Point, Point, Point, Point];
	const shape = spline([
		[upperStart[0], upperStart[1]],
		[upperElbow[0], upperElbow[1]],
		[top[0], top[1], true],
		[...bulge(-7)],
		[low[0], low[1], true],
		[lowerElbow[0], lowerElbow[1] + 10 * level],
		[lowerStart[0], lowerStart[1]],
	]);
	return { shape, top, low, bulge, along, elbow, wrist, hand: (arm.elbow + arm.wrist) * side };
}
type ArmPieces = ReturnType<typeof armPieces>;

function drawArm(p: Painter, arm: Arm, pieces: ArmPieces, side: 1 | -1, holds: boolean) {
	const { light } = p;
	const { shape, top, low, bulge, along, elbow, wrist } = pieces;
	const lining = spline([
		[top[0], top[1], true],
		[...bulge(11)],
		[low[0], low[1], true],
		[...bulge(-9)],
	]);
	p.form(lining, light.lining, light.liningShade, 9);
	const under = ribbon([elbow, mix(elbow, wrist, 0.6), wrist], (t) => lerp(12, 9.5, t));
	p.fill(under, light.tights);
	if (holds) microphone(p, wrist, pieces.hand, side);
	hand(p, wrist, pieces.hand, arm, side);
	p.form(shape, light.coat, light.coatShade, 10, 1.8);
	p.inside(shape, () => {
		const [x, y] = [along[0] * -8, along[1] * -8];
		const middle = bulge(-15);
		p.stroke(
			spline(
				[
					[top[0] + x, top[1] + y],
					[middle[0], middle[1]],
					[low[0] + x, low[1] + y],
				],
				false,
			),
			light.lining,
			4,
		);
	});
}

const THIGH = 92;
const SHIN = 92;

function leg(p: Painter, hip: Point, { thigh, shin, reach }: Leg, side: 1 | -1) {
	const { light } = p;
	const knee = polar(hip, thigh * side, THIGH * reach);
	const ankle = polar(knee, shin * side, SHIN);
	const limb = spline([
		[hip[0] - 21, hip[1], true],
		[knee[0] - 13, knee[1] - 4],
		[knee[0] - 14.5, knee[1] + 30],
		[ankle[0] - 9, ankle[1], true],
		[ankle[0] + 9, ankle[1], true],
		[knee[0] + 13.5, knee[1] + 28],
		[knee[0] + 13, knee[1] - 4],
		[hip[0] + 21, hip[1], true],
	]);
	p.form(limb, light.tights, light.line, 6, 1.8);
	p.inside(limb, () =>
		p.fill(
			ribbon(
				[
					[hip[0] - 9, hip[1] + 20],
					[knee[0] - 7, knee[1] - 6],
					[knee[0] - 8, knee[1] + 30],
					[ankle[0] - 4, ankle[1] - 8],
				],
				(t) => 2.6 * Math.sin(Math.PI * clamp(t + 0.1)),
			),
			light.tightsShine,
		),
	);
	const [ax, ay] = ankle;
	const out = (toe: number, heel: number) => (side > 0 ? toe : heel);
	const boot = spline([
		[ax - 19, ay - 40, true],
		[ax, ay - 35],
		[ax + 19, ay - 40, true],
		[ax + 16, ay],
		[ax + out(37, 19), ay + 15],
		[ax + out(40, 20), ay + 32, true],
		[ax - out(20, 40), ay + 32, true],
		[ax - out(19, 37), ay + 15],
		[ax - 16, ay],
	]);
	p.form(boot, light.coat, light.coatShade, 9, 1.8);
	const sole = new Path2D();
	sole.roundRect(ax - out(23, 43), ay + 27, 66, 16, 3);
	p.form(sole, light.lining, light.liningShade, 6, 1.4);
	p.inside(boot, () => {
		for (const y of [-22, -9, 4])
			p.stroke(
				spline(
					[
						[ax - 20, ay + y],
						[ax, ay + y + 5],
						[ax + 20, ay + y],
					],
					false,
				),
				light.tights,
				3,
			);
	});
}

/** Height of the base of her neck above the floor. */
export const STANDING = 377;

export interface Cloth {
	/** Sideways swing of the coat hem and of the sleeve mouths. */
	hem: number;
	sleeve: number;
}

/** Draws her with the base of her neck at the origin. Her soles stand on `STANDING`, that far below. */
export function drawSinger(
	ctx: Context,
	light: Light,
	pose: Pose,
	hair: Mane,
	cloth: Cloth,
	side: 1 | -1,
	/** Colour of the lit ends, when the scene has any. */
	tips: string | null = null,
) {
	const p = new Painter(ctx, light);
	const map = headMap(pose.yaw, pose.pitch);
	ctx.save();
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	const head = headAt(pose);
	const withHead = (draw: () => void) => {
		ctx.save();
		ctx.translate(head[0], head[1]);
		ctx.rotate(pose.roll);
		draw();
		ctx.restore();
	};
	withHead(() => pins(p, pose, map));
	mane(p, hair, tips);
	withHead(() => {
		backHair(p, pose.yaw, shellMap(pose.yaw, map));
		spool(p, spoolAt(pose, side), side);
	});

	const chest = Math.sin(pose.lean);
	const waist: Point = [-chest * 80 + pose.hips * 0.5, 96];
	const hipX = -chest * 130 + pose.hips * 1.3;
	const floor = 206;
	const hem = cloth.hem;
	const twist = pose.yaw * 7;
	const leftShoulder: Point = [-40 + twist * 0.4, 27 + pose.hips * 0.35];
	const rightShoulder: Point = [40 + twist * 0.4, 27 - pose.hips * 0.35];

	// The coat is open below the belt: back lining, then legs, then the two front panels.
	const skirtBack = spline([
		[waist[0] - 30, waist[1], true],
		[hipX - 100 + hem, floor - 4, true],
		[hipX - 40 + hem, floor - 16],
		[hipX + 40 + hem, floor - 16],
		[hipX + 100 + hem, floor - 6, true],
		[waist[0] + 30, waist[1], true],
	]);
	p.form(skirtBack, light.lining, light.liningShade, 14, 1.6);
	leg(p, [hipX - 24, 150], pose.legLeft, -1);
	leg(p, [hipX + 24, 150], pose.legRight, 1);
	p.inside(skirtBack, () => {
		// The coat shades the top of her legs.
		p.fill(
			spline([
				[hipX - 60, 120, true],
				[hipX + 70, 120, true],
				[hipX + 52, floor - 34, true],
				[hipX - 44, floor - 26, true],
			]),
			light.line,
		);
	});
	const panel = (s: 1 | -1) => {
		const gap = s > 0 ? 38 : 4;
		return spline([
			[waist[0] + (s > 0 ? 10 : -35), waist[1] - 4, true],
			[waist[0] + (s > 0 ? 35 : 12), waist[1] - 4, true],
			...(s > 0
				? ([
						[hipX + 74 + hem * 0.6, 152],
						[hipX + 112 + hem, floor, true],
						[hipX + 78 + hem * 1.1, floor + 15],
						[hipX + gap + hem * 1.2, floor + 6, true],
					] as Knot[])
				: ([
						[hipX + gap + hem * 1.2, floor + 10, true],
						[hipX - 48 + hem * 1.1, floor + 18],
						[hipX - 112 + hem, floor + 1, true],
						[hipX - 74 + hem * 0.6, 152],
					] as Knot[])),
		]);
	};
	for (const s of [1, -1] as const) {
		const shape = panel(s);
		p.form(shape, light.coat, light.coatShade, 13, 2);
		p.inside(shape, () => {
			for (const [from, to, width] of s > 0
				? ([[22, 74, 11]] as const)
				: ([
						[-24, -78, 12],
						[-4, -24, 9],
					] as const))
				p.fill(
					spline([
						[waist[0] + from, waist[1] + 14, true],
						[hipX + to + hem - width, floor + 24, true],
						[hipX + to + hem + width, floor + 24, true],
					]),
					light.coatShade,
				);
			p.stroke(
				spline(
					s > 0
						? [
								[hipX + 116 + hem, floor - 15],
								[hipX + 78 + hem * 1.1, floor + 1],
								[hipX + 30 + hem * 1.2, floor - 8],
							]
						: [
								[hipX + 14 + hem * 1.2, floor - 4],
								[hipX - 48 + hem * 1.1, floor + 4],
								[hipX - 116 + hem, floor - 14],
							],
					false,
				),
				light.lining,
				4.5,
			);
		});
	}

	const bodice = spline([
		[-15, 0, true],
		[-46, 15],
		[-48, 40],
		[waist[0] - 34, waist[1] + 3, true],
		[waist[0], waist[1] + 9],
		[waist[0] + 34, waist[1] + 3, true],
		[48, 40],
		[46, 15],
		[15, 0, true],
	]);
	p.form(bodice, light.coat, light.coatShade, 12, 1.8);
	const leftArm = armPieces(leftShoulder, pose.left, -1, cloth.sleeve);
	const rightArm = armPieces(rightShoulder, pose.right, 1, cloth.sleeve);
	const castOf = (path: Path2D) => {
		ctx.save();
		ctx.translate(-light.from[0] * 9, 9);
		p.fill(path, light.coatShade);
		ctx.restore();
	};
	for (const shape of [bodice, panel(1), panel(-1)])
		p.inside(shape, () => {
			castOf(leftArm.shape);
			castOf(rightArm.shape);
		});
	p.inside(bodice, () => {
		p.stroke(
			spline(
				[
					[-10 + twist, 6],
					[2 + twist, 52],
					[waist[0] + 12 + twist * 0.5, waist[1] + 6],
				],
				false,
			),
			light.coatShade,
			3,
		);
		for (const [x, y] of [
			[9, 30],
			[16, 52],
			[22, 74],
		] as const) {
			const button = new Path2D();
			button.arc(x + twist, y, 6.2, 0, 7);
			p.form(button, light.lining, light.liningShade, 3);
		}
	});
	const belt = ribbon(
		[
			[waist[0] - 37, waist[1] - 1],
			[waist[0] - 12, waist[1] + 5],
			[waist[0] + 14, waist[1] + 5],
			[waist[0] + 37, waist[1] - 1],
			[waist[0] + 38, waist[1] - 2],
		],
		() => 6.5,
	);
	p.fill(belt, light.tights);

	// The collar stands behind the jaw, its lining facing forward.
	const collarBack = spline([
		[-34, 16, true],
		[-47 + head[0] * 0.4, -26, true],
		[0, -14],
		[45 + head[0] * 0.4, -28, true],
		[33, 16, true],
	]);
	p.form(collarBack, light.lining, light.liningShade, 8, 1.6);
	const neck = spline([
		[-11, 22, true],
		[-10 + head[0] * 0.3, -16, true],
		[10 + head[0] * 0.3, -16, true],
		[11, 22, true],
	]);
	p.fill(neck, light.skinShade);

	// A raised arm crosses in front of the head. A lowered one stays behind the collar.
	const arms = [
		[pose.left, leftArm, -1, pose.mic === "left"],
		[pose.right, rightArm, 1, pose.mic === "right"],
	] as const;
	const isRaised = (arm: Arm) => Math.cos(arm.elbow) < -0.2;
	for (const [arm, pieces, s, holds] of arms) if (!isRaised(arm)) drawArm(p, arm, pieces, s, holds);
	for (const s of [-1, 1] as const) {
		const flap = spline([
			[s * 2 + twist * 0.5, 34, true],
			[s * 36, 20],
			[s * 47 + head[0] * 0.4, -26, true],
			[s * 28, 3],
			[s * 1 + twist * 0.5, 13, true],
		]);
		p.form(flap, light.coat, light.coatShade, 6, 1.6);
		p.inside(flap, () => p.stroke(flap, light.coatShade, 1.6));
	}
	withHead(() => {
		face(p, pose, map);
		frontHair(p, pose, map);
	});
	for (const [arm, pieces, s, holds] of arms) if (isRaised(arm)) drawArm(p, arm, pieces, s, holds);
	ctx.restore();
}

/** The centre of her face, relative to the base of her neck. */
export function headAt(pose: Pose): Point {
	return [Math.sin(pose.lean + pose.roll * 0.4) * 62, -62 + pose.pitch * 6];
}
