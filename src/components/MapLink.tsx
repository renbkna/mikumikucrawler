import { memo, useState } from "react";

/** A link between two places on the map, in pixels, and how it looks. */
interface MapLinkProps {
	fromX: number;
	fromY: number;
	toX: number;
	toY: number;
	depth: number;
	/** The link lies on the discovery path of the selected page. */
	active: boolean;
}

function Strokes({ fromX, fromY, toX, toY, depth }: Omit<MapLinkProps, "active">) {
	const middle = (fromY + toY) / 2;
	const path = `M${fromX} ${fromY} C${fromX} ${middle} ${toX} ${middle} ${toX} ${toY}`;
	return (
		<>
			<path d={path} strokeWidth="0.5em" stroke="#883972" />
			<path d={path} strokeWidth="0.25em" stroke={depth === 1 ? "#ff5998" : "#53efdc"} />
			<path d={path} strokeWidth="0.08em" stroke="white" />
		</>
	);
}

/**
 * The link at rest. A new one waits until its beam has drawn it, and only once: a new layout can
 * move the element in the document, which starts its animations again.
 */
export const MapLink = memo(function MapLink({
	active,
	drawn,
	...strokes
}: MapLinkProps & { drawn: boolean }) {
	const [settled, setSettled] = useState(false);
	return (
		<g data-draw={drawn && !settled} data-active={active} onAnimationEnd={() => setSettled(true)}>
			<Strokes {...strokes} />
		</g>
	);
});

/**
 * Draws a new link from the parent to the page, whose two places span it. The drawing uses
 * transforms alone, so the browser runs it without the main thread, which a crawl keeps busy. The
 * curve runs steadily across and down. A window that grows with the tip therefore shows exactly the
 * part it has passed.
 * The beam is gone once its light has faded, and the settled link stays.
 */
export const MapBeam = memo(function MapBeam({
	fromX,
	fromY,
	toX,
	toY,
	depth,
	active,
}: MapLinkProps) {
	const [faded, setFaded] = useState(false);
	if (faded) return null;
	const across = Math.abs(toX - fromX);
	const down = toY - fromY;
	const style = {
		left: fromX,
		top: fromY,
		scale: toX < fromX ? "-1 1" : "none",
		width: across,
		height: down,
	};
	return (
		<div
			className="map-beam"
			data-active={active}
			style={style}
			onAnimationEnd={(event) => {
				if (event.target === event.currentTarget) setFaded(true);
			}}
		>
			<div className="beam-head">
				<div className="beam-window">
					<svg aria-hidden="true">
						<Strokes fromX={0} fromY={0} toX={across} toY={down} depth={depth} />
					</svg>
				</div>
				<i className="beam-tip" />
			</div>
		</div>
	);
});
