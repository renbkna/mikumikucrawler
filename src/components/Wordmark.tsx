/**
 * Our own lettering, cut on the slant of her fringe. Units: capitals are 700 high, the baseline is 0.
 * The dots of the i are her ring pupils.
 */
const glyphs: Record<string, { width: number; path: string; dot?: readonly [number, number] }> = {
	M: {
		width: 650,
		path: "M 0,-664 L 196,-712 L 332,-306 L 466,-700 L 650,-700 L 650,0 L 492,0 L 492,-428 L 372,-84 L 276,-84 L 146,-440 L 146,0 L 0,0 Z",
	},
	i: { width: 156, path: "M 0,-466 L 156,-506 L 156,0 L 0,0 Z", dot: [78, -628] },
	l: { width: 156, path: "M 0,-700 L 156,-740 L 156,0 L 0,0 Z" },
	k: {
		width: 492,
		path: "M 0,-700 L 156,-740 L 156,-276 C 222,-330 262,-404 280,-500 L 452,-500 C 428,-396 372,-318 300,-262 C 372,-222 398,-150 424,-92 C 440,-56 460,-22 492,0 L 304,0 C 262,-40 250,-170 156,-196 L 156,0 L 0,0 Z",
	},
	u: {
		width: 470,
		path: "M 0,-466 L 156,-506 L 156,-176 C 156,-122 182,-100 218,-100 C 258,-100 296,-126 314,-172 L 314,-466 L 470,-506 L 470,0 L 314,0 L 314,-62 C 280,-12 226,14 158,14 C 52,14 0,-52 0,-156 Z",
	},
	C: {
		width: 540,
		path: "M 532,-470 C 512,-630 430,-714 300,-714 C 110,-714 0,-560 0,-348 C 0,-126 116,14 302,14 C 430,14 512,-56 548,-206 C 494,-136 438,-108 376,-110 C 244,-114 174,-214 174,-364 C 174,-506 224,-598 306,-598 C 366,-598 398,-556 404,-470 Z",
	},
	r: {
		width: 340,
		path: "M 0,-466 L 156,-506 L 156,-404 C 192,-476 252,-518 344,-512 C 362,-450 352,-396 326,-346 C 250,-372 184,-344 156,-262 L 156,0 L 0,0 Z",
	},
	a: {
		width: 476,
		path: "M 226,-514 C 90,-514 0,-404 0,-248 C 0,-92 78,14 198,14 C 258,14 298,-12 320,-60 L 320,0 L 476,0 L 476,-540 L 320,-500 L 320,-446 C 300,-490 272,-514 226,-514 Z M 240,-404 C 294,-404 320,-344 320,-250 C 320,-152 292,-98 240,-98 C 188,-98 160,-156 160,-250 C 160,-344 190,-404 240,-404 Z",
	},
	w: {
		width: 730,
		path: "M -4,-466 L 152,-506 L 226,-176 L 304,-500 L 428,-500 L 508,-176 L 584,-500 L 738,-540 L 598,0 L 432,0 L 364,-272 L 296,0 L 132,0 Z",
	},
	e: {
		width: 486,
		path: "M 248,-514 C 98,-514 0,-402 0,-246 C 0,-86 104,14 262,14 C 376,14 452,-36 492,-138 C 434,-104 374,-90 314,-94 C 222,-100 166,-134 158,-208 L 488,-208 C 494,-392 408,-514 248,-514 Z M 158,-298 C 162,-372 196,-416 246,-416 C 302,-416 332,-372 334,-298 Z",
	},
};
const GAP = 30;
const SPACE = 190;
const LEADING = 790;

function set(line: string) {
	let x = 0;
	const letters = [...line].flatMap((character, index) => {
		if (character === " ") {
			x += SPACE;
			return [];
		}
		const glyph = glyphs[character];
		if (!glyph) throw new Error(`The wordmark has no letter ${character}`);
		const at = x;
		x += glyph.width + GAP;
		return [{ key: `${index}${character}`, x: at, ...glyph }];
	});
	return { line, letters, width: x - GAP };
}

export function Wordmark({ lines }: { lines: readonly string[] }) {
	const rows = lines.map(set);
	const width = Math.max(...rows.map((row) => row.width));
	return (
		<svg
			className="wordmark"
			viewBox={`0 -742 ${width} ${(rows.length - 1) * LEADING + 760}`}
			role="img"
			aria-label={lines.join(" ")}
		>
			{rows.map(({ letters }, row) =>
				letters.map(({ key, x, path, dot }) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: Lines of a fixed wordmark never move.
					<g key={`${row}${key}`} transform={`translate(${x} ${row * LEADING})`}>
						<path d={path} fill="currentColor" fillRule="evenodd" />
						{dot && (
							<g className="pupil" transform={`translate(${dot[0]} ${dot[1]})`}>
								<circle r="84" />
								<circle r="62" />
								<circle r="39" />
								<circle r="17" />
							</g>
						)}
					</g>
				)),
			)}
		</svg>
	);
}
