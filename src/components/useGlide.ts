import { type RefObject, useLayoutEffect, useRef } from "react";

/**
 * Lets a centred element that a new layout has moved glide to its place from where it is seen now.
 *
 * The element is laid out at its new place at once, and only a transform animates, so the browser
 * runs the movement without the main thread. CSS transitions of `left` and `top` would lay out the
 * map for every frame and send React several events per node, which made fast crawls stutter.
 */
export function useGlide(element: RefObject<HTMLElement | null>, x: number, y: number) {
	const last = useRef({ x, y, dx: 0, dy: 0, animation: null as Animation | null });
	useLayoutEffect(() => {
		const from = last.current;
		if (from.x === x && from.y === y) return;
		const { animation } = from;
		// A movement that is still under way leaves this part of its distance.
		const rest = 1 - (animation?.effect?.getComputedTiming().progress ?? 1);
		const dx = from.x - x + rest * from.dx;
		const dy = from.y - y + rest * from.dy;
		animation?.cancel();
		const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
		last.current = {
			x,
			y,
			dx,
			dy,
			animation:
				still || !element.current
					? null
					: element.current.animate(
							{ translate: [`calc(${dx}px - 50%) calc(${dy}px - 50%)`, "-50% -50%"] },
							{ duration: 380, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
						),
		};
	}, [element, x, y]);
}
