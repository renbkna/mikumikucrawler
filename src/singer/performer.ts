import { type Cloth, drawSinger, headAt, type Light, spoolAt } from "./draw";
import { clamp, type Point } from "./geometry";
import { Mane, type ManeForce, type ManeKnot } from "./mane";
import type { Pose } from "./pose";

type Numbers = { [key: string]: Numbers | number | string };
interface Channel {
	holder: Numbers;
	key: string;
	velocity: number;
	stiffness: number;
}

/** The face answers first, then the arms, and the body carries its weight behind them. */
const STIFFNESS: Record<string, number> = { face: 420, left: 150, right: 150, pins: 260, yaw: 170 };
const BODY = 95;
const STILL = 0.012;

const copy = (pose: Pose): Pose => structuredClone(pose);

function channelsOf(holder: Numbers, stiffness?: number): Channel[] {
	return Object.keys(holder).flatMap((key) => {
		const value = holder[key];
		const own = stiffness ?? STIFFNESS[key] ?? BODY;
		if (typeof value === "number") return [{ holder, key, velocity: 0, stiffness: own }];
		return typeof value === "object" ? channelsOf(value, own) : [];
	});
}

export interface Hair {
	side: 1 | -1;
	shape: readonly ManeKnot[];
	wind: number;
}

/** Tadori in motion: springs carry her between poses, and hair and cloth follow the body. */
export class Performer {
	readonly mane = new Mane();
	readonly hair: Hair;
	private readonly pose: Pose;
	private readonly channels: Channel[];
	private readonly cloth: Cloth = { hem: 0, sleeve: 0 };
	private hemSpeed = 0;
	private sleeveSpeed = 0;
	private target: Pose;
	private lids = 0;
	private gaze: Point | null = null;

	constructor(pose: Pose, hair: Hair) {
		this.pose = copy(pose);
		this.target = pose;
		this.hair = { ...hair };
		this.channels = channelsOf(this.pose as unknown as Numbers);
	}

	/** Moves towards a pose. */
	act(pose: Pose) {
		if (pose === this.target) return;
		// Eyes close briefly when attention shifts, as people's do.
		if (Math.abs(pose.yaw - this.target.yaw) > 0.15) this.blink();
		this.target = pose;
		this.pose.mic = pose.mic;
	}

	/** Is in a pose at once, as after a cut. */
	cut(pose: Pose) {
		this.target = pose;
		this.pose.mic = pose.mic;
		for (const channel of this.channels) channel.velocity = 0;
		this.eachTarget((channel, value) => {
			channel.holder[channel.key] = value;
		});
		this.cloth.hem = this.cloth.sleeve = this.hemSpeed = this.sleeveSpeed = this.lids = 0;
		this.mane.settle(this.force());
	}

	/** Eyes and head follow a direction, each component from -1 to 1. Null returns to the pose. */
	look(direction: Point | null) {
		if (direction && !this.gaze) this.blink();
		this.gaze = direction;
	}

	blink() {
		if (this.lids <= 0) this.lids = 1;
	}

	private eachTarget(visit: (channel: Channel, value: number) => void) {
		const walk = (value: unknown, index: number): number => {
			if (typeof value === "number") {
				const channel = this.channels[index];
				if (channel) visit(channel, value);
				return index + 1;
			}
			if (typeof value !== "object" || value === null) return index;
			let next = index;
			for (const child of Object.values(value)) next = walk(child, next);
			return next;
		};
		walk(this.target, 0);
	}

	private force(): ManeForce {
		const head = headAt(this.pose);
		const spool = spoolAt(this.pose, this.hair.side);
		const cos = Math.cos(this.pose.roll);
		const sin = Math.sin(this.pose.roll);
		return {
			...this.hair,
			anchor: [
				head[0] + spool[0] * cos - spool[1] * sin,
				head[1] + spool[0] * sin + spool[1] * cos,
			],
			angle: this.pose.roll + this.pose.lean,
		};
	}

	/** Returns false once everything has come to rest, so the caller can stop drawing. */
	advance(seconds: number): boolean {
		const step = Math.min(seconds, 0.05);
		const hips = this.pose.hips + this.pose.lean * 120;
		let fastest = 0;
		this.eachTarget((channel, value) => {
			let wanted = value;
			if (this.gaze) {
				if (channel.key === "gazeX") wanted += this.gaze[0];
				else if (channel.key === "gazeY") wanted += this.gaze[1];
				else if (channel.key === "yaw") wanted += this.gaze[0] * 0.2;
				else if (channel.key === "pitch") wanted += this.gaze[1] * 0.12;
			}
			const current = channel.holder[channel.key] as number;
			// Slightly under-damped: she arrives, passes the pose a little and settles.
			const damping = 2 * Math.sqrt(channel.stiffness) * 0.72;
			channel.velocity +=
				((wanted - current) * channel.stiffness - channel.velocity * damping) * step;
			channel.holder[channel.key] = current + channel.velocity * step;
			fastest = Math.max(fastest, Math.abs(channel.velocity), Math.abs(wanted - current));
		});
		const drag = (this.pose.hips + this.pose.lean * 120 - hips) / Math.max(step, 0.001);
		const { cloth, hair } = this;
		const blow = hair.wind * hair.side * 26;
		this.hemSpeed += ((blow - cloth.hem) * 90 - this.hemSpeed * 9 - drag * 5) * step;
		cloth.hem = clamp(cloth.hem + this.hemSpeed * step, -46, 46);
		this.sleeveSpeed +=
			((blow * 0.7 - cloth.sleeve) * 120 - this.sleeveSpeed * 9 - drag * 4) * step;
		cloth.sleeve = clamp(cloth.sleeve + this.sleeveSpeed * step, -34, 34);
		if (this.lids > 0) this.lids -= step / 0.17;
		const hairSpeed = this.mane.advance(seconds, this.force());
		return (
			this.lids > 0 ||
			fastest > STILL ||
			hairSpeed > STILL * 3 ||
			Math.abs(this.hemSpeed) + Math.abs(this.sleeveSpeed) > STILL * 20
		);
	}

	/** Draws with the base of her neck at the context's origin. */
	draw(ctx: CanvasRenderingContext2D, light: Light, tips: string | null = null) {
		const { eyes } = this.pose.face;
		// A blink closes fast and opens slower.
		const shut = this.lids > 0 ? Math.min(1, (1 - this.lids) * 4, this.lids * 1.7) : 0;
		this.pose.face.eyes = eyes * (1 - shut);
		drawSinger(ctx, light, this.pose, this.mane, this.cloth, this.hair.side, tips);
		this.pose.face.eyes = eyes;
	}

	/** Where the mane is gathered and where its longest strand ends, in the same space as `draw`. */
	get spool(): Point {
		return this.force().anchor;
	}
}
