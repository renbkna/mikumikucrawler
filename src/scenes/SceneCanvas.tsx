import { useEffect, useRef } from "react";
import { type CreateScene, Stage } from "./stage";

/**
 * A decorative canvas whose drawing code loads after the page works. Until then, and when loading
 * or drawing fails, the element stays empty and the page around it is complete without it.
 */
export function SceneCanvas<State>({
	load,
	state,
	className,
}: {
	/** A module-level function, so that every scene is its own chunk. */
	load: () => Promise<CreateScene<State>>;
	state: State;
	className: string;
}) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const stage = useRef<Stage<State> | null>(null);
	const latest = useRef(state);
	useEffect(() => {
		latest.current = state;
		stage.current?.update(state);
	}, [state]);
	useEffect(() => {
		let disposed = false;
		void load()
			.then((create) => {
				const element = canvas.current;
				if (disposed || !element) return;
				stage.current = new Stage(element, create, latest.current);
				element.dataset.scene = "ready";
			})
			.catch((error: unknown) => {
				// biome-ignore lint/suspicious/noConsole: The page works without this picture, so say why it is missing.
				if (!disposed) console.warn("A scene could not be drawn.", error);
			});
		return () => {
			disposed = true;
			stage.current?.dispose();
			stage.current = null;
		};
	}, [load]);
	return (
		<div className={className} aria-hidden="true">
			<canvas ref={canvas} />
		</div>
	);
}
