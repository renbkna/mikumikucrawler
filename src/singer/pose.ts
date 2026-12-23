import { lerp } from "./geometry";

/** How far each finger curls, from 0 (straight) to 1 (closed). Order: thumb, index, middle, ring, little. */
export type Fingers = readonly [number, number, number, number, number];
export const fingers = {
	relaxed: [0.25, 0.3, 0.38, 0.46, 0.55],
	open: [0, 0, 0, 0, 0.05],
	fist: [0.9, 1, 1, 1, 1],
	one: [0.9, 0, 1, 1, 1],
	two: [0.9, 0, 0, 1, 1],
	three: [0.9, 0, 0, 0, 1],
} as const satisfies Record<string, Fingers>;

export interface Arm {
	/** Upper arm, in radians away from the body. 0 hangs down, PI points up. */
	shoulder: number;
	/** Forearm, in the same frame as the upper arm. */
	elbow: number;
	/** Hand, relative to the forearm. */
	wrist: number;
	fingers: Fingers;
	/** Finger spread in radians. */
	fan: number;
}

export interface Leg {
	/** Thigh and shin, in radians away from the body. */
	thigh: number;
	shin: number;
	/** Thigh length as the viewer sees it: 1 standing, 0.3 seated towards the viewer. */
	reach: number;
}

export interface Face {
	/** 0 closed, 1 open, 1.25 startled. */
	eyes: number;
	/** Lower lids push up, as in a real smile. */
	squint: number;
	gazeX: number;
	gazeY: number;
	/** Pupil size. */
	iris: number;
	browLift: number;
	/** Positive angers, negative worries. */
	browTilt: number;
	/** Mouth opening height, width and the lift of its corners. */
	mouthOpen: number;
	mouthWide: number;
	smile: number;
	blush: number;
}

export interface Pose {
	/** Head turn, nod and tilt, in radians. */
	yaw: number;
	pitch: number;
	roll: number;
	/** Whole-body lean, and the shift of the hips against the shoulders. */
	lean: number;
	hips: number;
	left: Arm;
	right: Arm;
	legLeft: Leg;
	legRight: Leg;
	/** 0 folds the eight pins together, 1 opens the whole fan. */
	pins: number;
	face: Face;
	/** Which hand holds the microphone. */
	mic: "left" | "right" | "none";
}

export const faces = {
	calm: {
		eyes: 0.94,
		squint: 0.08,
		gazeX: 0,
		gazeY: 0,
		iris: 1,
		browLift: 0,
		browTilt: 0,
		mouthOpen: 0,
		mouthWide: 0.8,
		smile: 0.55,
		blush: 0.4,
	},
	bright: {
		eyes: 1.06,
		squint: 0.3,
		gazeX: 0,
		gazeY: 0,
		iris: 1.05,
		browLift: 0.6,
		browTilt: -0.05,
		mouthOpen: 0.62,
		mouthWide: 1.1,
		smile: 1,
		blush: 0.8,
	},
	startled: {
		eyes: 1.26,
		squint: 0,
		gazeX: 0,
		gazeY: 0,
		iris: 0.68,
		browLift: 1,
		browTilt: -0.25,
		mouthOpen: 0.32,
		mouthWide: 0.42,
		smile: -0.2,
		blush: 0,
	},
	sorry: {
		eyes: 0.72,
		squint: 0.12,
		gazeX: 0,
		gazeY: 0.5,
		iris: 0.94,
		browLift: 0.3,
		browTilt: -0.75,
		mouthOpen: 0,
		mouthWide: 0.5,
		smile: -0.6,
		blush: 0.2,
	},
	asleep: {
		eyes: 0,
		squint: 0,
		gazeX: 0,
		gazeY: 0,
		iris: 1,
		browLift: 0.15,
		browTilt: -0.15,
		mouthOpen: 0.1,
		mouthWide: 0.3,
		smile: 0.1,
		blush: 0.5,
	},
	focused: {
		eyes: 0.8,
		squint: 0.24,
		gazeX: 0,
		gazeY: 0,
		iris: 0.94,
		browLift: -0.5,
		browTilt: 0.55,
		mouthOpen: 0,
		mouthWide: 0.72,
		smile: 0.4,
		blush: 0,
	},
	singing: {
		eyes: 0.9,
		squint: 0.2,
		gazeX: 0,
		gazeY: -0.1,
		iris: 1,
		browLift: 0.4,
		browTilt: 0.45,
		mouthOpen: 1,
		mouthWide: 1,
		smile: 0.5,
		blush: 0.4,
	},
	joy: {
		eyes: 0,
		squint: 1,
		gazeX: 0,
		gazeY: 0,
		iris: 1,
		browLift: 0.7,
		browTilt: -0.1,
		mouthOpen: 0.75,
		mouthWide: 1.15,
		smile: 1,
		blush: 1,
	},
} as const satisfies Record<string, Face>;

const hang: Arm = { shoulder: 0.32, elbow: 0.16, wrist: 0, fingers: fingers.relaxed, fan: 0.08 };
const holdMic: Arm = { shoulder: 0.42, elbow: -2.52, wrist: 0.1, fingers: fingers.fist, fan: 0 };

const legs = (thigh: number, shin = thigh * 0.3, reach = 1): Leg => ({ thigh, shin, reach });

export const poses = {
	/** Weight on one leg, microphone up, waiting for the next page. */
	stand: {
		yaw: 0.3,
		pitch: 0,
		roll: 0.07,
		lean: 0.05,
		hips: -13,
		left: { ...hang, shoulder: 0.42, elbow: 0.12 },
		right: holdMic,
		legLeft: legs(0.02, -0.02),
		legRight: legs(0.24, 0.12),
		pins: 0.8,
		face: faces.calm,
		mic: "right",
	},
	sing: {
		yaw: 0.44,
		pitch: -0.12,
		roll: -0.13,
		lean: -0.13,
		hips: 14,
		left: { shoulder: 1.85, elbow: 2.25, wrist: 0.15, fingers: fingers.open, fan: 0.16 },
		right: { ...holdMic, shoulder: 0.66, elbow: -2.42 },
		legLeft: legs(0.36, 0.2),
		legRight: legs(0.1, -0.04),
		pins: 1,
		face: faces.singing,
		mic: "right",
	},
	count: {
		yaw: -0.22,
		pitch: 0.03,
		roll: 0.09,
		lean: 0.07,
		hips: -12,
		left: { shoulder: 0.72, elbow: 2.86, wrist: 0.06, fingers: fingers.one, fan: 0.12 },
		right: { shoulder: 0.56, elbow: -0.5, wrist: 0, fingers: fingers.fist, fan: 0 },
		legLeft: legs(0.06, 0),
		legRight: legs(0.3, 0.16),
		pins: 0.9,
		face: faces.focused,
		mic: "right",
	},
	/** Braced against her own voice. The beam leaves to the right. */
	beam: {
		yaw: 0.62,
		pitch: -0.05,
		roll: -0.16,
		lean: -0.24,
		hips: 26,
		left: { shoulder: 1.2, elbow: 0.75, wrist: -0.2, fingers: fingers.open, fan: 0.2 },
		right: { shoulder: 1.05, elbow: 2.35, wrist: -0.4, fingers: fingers.fist, fan: 0 },
		legLeft: legs(0.62, 0.5),
		legRight: legs(0.34, 0.02),
		pins: 1,
		face: { ...faces.singing, eyes: 0.72, browTilt: 0.9 },
		mic: "right",
	},
	/** On the edge of the stage, boots over the drop. */
	sit: {
		yaw: 0.34,
		pitch: 0.06,
		roll: 0.06,
		lean: -0.04,
		hips: 4,
		left: { shoulder: 0.5, elbow: 0.05, wrist: 0.35, fingers: fingers.relaxed, fan: 0.1 },
		right: holdMic,
		legLeft: legs(0.1, 0.04, 0.24),
		legRight: legs(0.22, -0.1, 0.28),
		pins: 0.7,
		face: faces.calm,
		mic: "right",
	},
} as const satisfies Record<string, Pose>;

/** Interpolates every number of two values of the same shape. Text switches half way. */
export function blend<T>(from: T, to: T, t: number): T {
	if (typeof from === "number" && typeof to === "number") return lerp(from, to, t) as T;
	if (typeof from !== "object" || from === null) return t < 0.5 ? from : to;
	if (Array.isArray(from))
		return from.map((value, i) => blend(value, (to as unknown[])[i], t)) as T;
	return Object.fromEntries(
		Object.entries(from).map(([key, value]) => [
			key,
			blend(value, (to as Record<string, unknown>)[key], t),
		]),
	) as T;
}
