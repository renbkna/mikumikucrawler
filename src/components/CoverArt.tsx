import { useState } from "react";
import { BeamLoop } from "./TheatreOverlay";

export function CoverArt() {
	const [beam, setBeam] = useState(false);
	return (
		<>
			<div className="cover-print" aria-hidden="true">
				<div className={beam ? "cover-frame cover-beam" : "cover-frame cover-still"}>
					{beam && <BeamLoop />}
				</div>
			</div>
			<button
				type="button"
				className="edition"
				aria-label="Beam preview"
				aria-pressed={beam}
				title="Beam preview"
				onClick={() => setBeam(!beam)}
			>
				<svg viewBox="0 0 120 108" aria-hidden="true">
					<path
						d="M60 100C-39 42 21 -20 60 22C99 -20 159 42 60 100Z"
						fill={beam ? "#ff5392" : "var(--lemon)"}
						stroke="var(--ink)"
						strokeWidth="5"
						strokeLinejoin="round"
					/>
					<path
						fill={beam ? "#d52268" : "#ffbc48"}
						d="M14 50Q47 94 105 53Q94 76 60 96Q27 76 14 50Z"
					/>
					<path
						d="M21 33Q24 23 34 22"
						fill="none"
						stroke="#fff9fc"
						strokeWidth="7"
						strokeLinecap="round"
					/>
				</svg>
				<span aria-hidden="true">01</span>
			</button>
		</>
	);
}
