import { type RefObject, useCallback } from "react";

/**
 * A ref for an element that can leave the page while the focus is inside it. The focus then moves to
 * `next`, because the browser would drop it.
 */
export function useFocusHandoff(next: RefObject<HTMLElement | null>) {
	return useCallback(
		(element: HTMLElement | null) => () => {
			if (element?.contains(document.activeElement)) next.current?.focus({ preventScroll: true });
		},
		[next],
	);
}
