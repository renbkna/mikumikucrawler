import { daylight } from "../singer/draw";
import type { Point } from "../singer/geometry";
import type { ManeKnot } from "../singer/mane";
import { Performer } from "../singer/performer";
import { faces, type Pose, poses } from "../singer/pose";
import type { CreateScene } from "./stage";

export interface LobbyState {
	/** What the address field says so far. */
	address: "empty" | "typing" | "valid" | "invalid";
	/** Counts keystrokes. Each one runs down her hair. */
	strokes: number;
	/** The bundled song is playing. */
	singing: boolean;
	focused: boolean;
}

const wait: Pose = {
	...poses.stand,
	yaw: -0.3,
	roll: -0.06,
	lean: 0.03,
	right: { ...poses.stand.right, shoulder: 0.5, elbow: -2.6 },
};
const acts = {
	empty: wait,
	typing: { ...wait, yaw: -0.42, pitch: 0.1, face: { ...faces.focused, gazeX: -0.55, gazeY: 0.6 } },
	valid: { ...wait, roll: -0.12, pitch: -0.04, face: faces.bright },
	invalid: { ...wait, roll: 0.09, pins: 0.35, face: { ...faces.sorry, gazeX: -0.5 } },
	singing: {
		...wait,
		roll: -0.14,
		pitch: -0.12,
		lean: -0.05,
		pins: 1,
		face: { ...faces.singing, eyes: 0.55 },
	},
} satisfies Record<string, Pose>;

/** Her place on the poster, and the curve her mane takes around the words. */
function compose(canvas: HTMLElement, width: number, height: number) {
	const origin = canvas.getBoundingClientRect();
	const rect = (selector: string) => {
		const element = canvas.parentElement?.querySelector(selector);
		if (!element) throw new Error(`The poster has no ${selector}`);
		const box = element.getBoundingClientRect();
		return {
			left: box.left - origin.left,
			right: box.right - origin.left,
			top: box.top - origin.top,
			bottom: box.bottom - origin.top,
		};
	};
	const title = rect("h1");
	const form = rect(".launch-form");
	if (width / height > 1.05) {
		const scale = Math.min(height / 385, width / 610);
		const thick = Math.min(width * 0.083, height * 0.135);
		const x = width - Math.max(scale * 128, width * 0.205);
		const y = height * 0.54;
		const inner = title.left - thick * 1.05;
		const middle = (title.top + title.bottom) / 2;
		const under = (form.top + form.bottom) / 2;
		return {
			scale,
			x,
			y,
			curve: [
				[title.right + (x - title.right) * 0.5, title.top - thick * 0.75, thick * 0.6],
				[title.right * 0.86, title.top - thick * 1.25, thick * 0.9],
				[(title.left + title.right) * 0.5, title.top - thick * 1.4, thick],
				[title.left + thick * 0.4, title.top - thick * 1.05, thick],
				[inner - thick * 0.2, title.top + thick * 0.5, thick * 0.94],
				[inner - thick * 0.4, middle, thick * 0.92],
				[inner, title.bottom - thick * 0.1, thick],
				[title.left + thick * 0.9, under - thick * 0.1, thick * 1.12],
				[(form.left + form.right) * 0.5, under + thick * 0.24, thick * 1.1],
				[form.right * 0.92, under + thick * 0.2, thick * 0.95],
				[x - scale * 34, under - thick * 0.5, thick * 0.62],
			] satisfies ManeKnot[],
		};
	}
	// On a tall screen she stands above the words and her mane runs down the left edge into them.
	const scale = Math.min(title.top / 212, width / 214);
	const thick = Math.min(width * 0.13, 74);
	const x = width * 0.56;
	const y = title.top - scale * 34;
	return {
		scale,
		x,
		y,
		curve: [
			[width * 0.2, y - scale * 150, thick * 0.6],
			[width * 0.05, y - scale * 118, thick * 0.85],
			[-width * 0.015, y - scale * 40, thick],
			[width * 0.02, title.top + thick * 0.4, thick * 1.25],
			[width * 0.2, form.top, thick * 1.6],
			[width * 0.5, form.bottom, thick * 1.6],
			[width * 0.9, form.bottom + thick, thick * 1.2],
		] satisfies ManeKnot[],
	};
}

export const createLobby: CreateScene<LobbyState> = (canvas) => {
	const performer = new Performer(wait, {
		side: -1,
		shape: [[0, 0, 0] as const, [0, 1, 0] as const],
		wind: 0,
	});
	let place = { x: 0, y: 0, scale: 1 };
	let state: LobbyState = { address: "empty", strokes: 0, singing: false, focused: false };
	let placed = false;
	let pointer: Point | null = null;

	// Her eyes follow a mouse. A finger has no position between taps.
	const follow = (event: PointerEvent) => {
		if (event.pointerType !== "mouse" || !placed) return;
		if (!canvas.isConnected) {
			removeEventListener("pointermove", follow);
			return;
		}
		const box = canvas.getBoundingClientRect();
		const dx = (event.clientX - box.left - place.x) / (place.scale * 330);
		const dy = (event.clientY - box.top - (place.y - place.scale * 62)) / (place.scale * 260);
		pointer = [Math.max(-1, Math.min(1, dx)), Math.max(-1, Math.min(1, dy))];
		if (state.address !== "typing" && !state.singing) performer.look(pointer);
		canvas.dispatchEvent(new Event("stagewake"));
	};
	addEventListener("pointermove", follow, { passive: true });

	return {
		update(next) {
			if (next.strokes !== state.strokes) performer.mane.push(-1.4, 2.2);
			if (next.address !== state.address && next.address === "valid") performer.mane.push(-5, -7);
			state = next;
			const acting = next.singing ? "singing" : next.address;
			performer.act(acts[acting]);
			performer.look(acting === "typing" || acting === "singing" ? null : pointer);
		},
		resize(width, height) {
			const { curve, ...at } = compose(canvas, width, height);
			place = at;
			performer.cut(acts[state.singing ? "singing" : state.address]);
			const [ax, ay] = performer.spool;
			performer.hair.shape = [
				[0, 0, 15],
				...curve.map(
					([x, y, half]) =>
						[-((x - at.x) / at.scale - ax), (y - at.y) / at.scale - ay, half / at.scale] as const,
				),
			];
			performer.cut(acts[state.singing ? "singing" : state.address]);
			placed = true;
		},
		advance: (seconds) => performer.advance(seconds),
		draw(context) {
			context.save();
			context.translate(place.x, place.y);
			context.scale(place.scale, place.scale);
			performer.draw(context, daylight, state.address === "valid" ? daylight.iris : null);
			context.restore();
		},
	};
};
