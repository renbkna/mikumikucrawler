import { Pause, SkipForward } from "lucide-react";
import {
	type CSSProperties,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";

import { type Cue, shotAt } from "./loveCall";
import { Sticker } from "./Sticker";

const LOOP_START = 15.86;
const LOOP_END = 17.53;

/** Called by the submit gesture so browser audio permission is still available. */
export function useBeam(isCrawling: boolean, onError: (source: "Audio" | "Preview") => void) {
	const [cue, setCue] = useState<Cue | null>(null);
	const [volume, setVolume] = useState(65);
	const lastAudibleVolume = useRef(volume);
	const [playing, setPlaying] = useState(false);
	const live = useRef(isCrawling);
	const session = useRef<{ audio: HTMLAudioElement; dispose: () => void } | null>(null);
	useEffect(() => {
		live.current = isCrawling;
	}, [isCrawling]);
	useEffect(() => () => session.current?.dispose(), []);
	const skip = useCallback(() => {
		session.current?.dispose();
		setCue(null);
		setPlaying(false);
	}, []);
	const play = (mode: "intro" | "preview") => {
		skip();
		const audio = new Audio("/audio.mp3");
		audio.volume = volume / 100;
		const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
		let frame = 0;
		let watchdog: ReturnType<typeof setTimeout>;
		let lastCue: Cue | null = null;

		const failed = () => {
			if (session.current?.audio !== audio) return;
			skip();
			onError(mode === "intro" ? "Audio" : "Preview");
		};
		const check = () => {
			if (session.current?.audio !== audio) return;
			const next =
				mode === "intro" && !motion.matches ? (shotAt(audio.currentTime)?.[1] ?? null) : null;
			if (next !== lastCue) {
				lastCue = next;
				setCue(next);
			}
			if (next !== null) frame = requestAnimationFrame(check);
		};
		session.current = {
			audio,
			dispose() {
				session.current = null;
				cancelAnimationFrame(frame);
				clearTimeout(watchdog);
				audio.ontimeupdate = audio.onended = audio.onerror = null;
				audio.pause();
				audio.removeAttribute("src");
				audio.load();
			},
		};
		const arm = () => {
			clearTimeout(watchdog);
			watchdog = setTimeout(failed, 4000);
		};
		audio.onerror = failed;
		audio.onended = skip;
		audio.ontimeupdate = () => {
			arm();
			if (mode === "intro" && live.current && audio.currentTime >= LOOP_END)
				audio.currentTime = LOOP_START;
		};
		arm();
		setPlaying(true);
		void audio.play().catch(failed);
		check();
	};
	function changeVolume(value: number) {
		if (value > 0) lastAudibleVolume.current = value;
		if (session.current) session.current.audio.volume = value / 100;
		setVolume(value);
	}
	function toggleMute() {
		changeVolume(volume ? 0 : lastAudibleVolume.current);
	}
	return {
		cue,
		playing,
		skip,
		launch: () => play("intro"),
		preview: () => play("preview"),
		volume,
		changeVolume,
		toggleMute,
	};
}

export function SoundControl({
	volume,
	changeVolume,
	toggleMute,
}: Pick<ReturnType<typeof useBeam>, "volume" | "changeVolume" | "toggleMute">) {
	return (
		<div className="sound" data-muted={volume === 0}>
			<button
				type="button"
				aria-label={volume ? "Mute music" : "Unmute music"}
				title={volume ? "Mute music" : "Unmute music"}
				onClick={toggleMute}
			>
				<Sticker name={volume ? "music" : "muted"} size={28} />
			</button>
			<input
				type="range"
				min="0"
				max="100"
				aria-label="Volume control"
				aria-valuetext={volume ? `${volume}%` : "Muted"}
				style={{ "--level": `${volume}%` } as CSSProperties}
				value={volume}
				onChange={(event) => changeVolume(event.target.valueAsNumber)}
			/>
			<span className="level-hint" aria-hidden="true">
				{volume}%
			</span>
		</div>
	);
}

// Both surfaces keep the HD still underneath until the first frame plays.
export function BeamLoop() {
	return (
		<video
			className="beam-loop"
			muted
			loop
			playsInline
			autoPlay
			onPlaying={(event) => {
				event.currentTarget.style.opacity = "1";
			}}
			onError={(event) => {
				event.currentTarget.style.opacity = "0";
			}}
		>
			<source src="/beam.webm" type="video/webm" media="(prefers-reduced-motion: no-preference)" />
		</video>
	);
}

export function TheatreOverlay({
	beam,
	canPause,
	pause,
}: {
	beam: ReturnType<typeof useBeam>;
	canPause: boolean;
	pause: () => void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	useLayoutEffect(() => {
		dialog.current?.showModal();
	}, []);
	const { cue } = beam;
	const counting = cue === "1" || cue === "2" || cue === "3";
	const charging = cue === "Charging";
	return (
		<dialog
			ref={dialog}
			className="theatre"
			aria-label="Miku Miku Beam launch"
			data-cue={cue}
			onCancel={beam.skip}
		>
			{!charging && !counting && (
				<div className="beam-clip" aria-hidden="true">
					<BeamLoop />
				</div>
			)}
			<div className="comic" aria-hidden="true">
				<div className="ready-pose still" />
				<div className="ready-pose half" />
				<div className="ready-pose full" />
			</div>
			{/* Keep Skip mounted so keyboard focus survives the transition from black. */}
			<div className="cinema-controls">
				{!charging && <SoundControl {...beam} />}
				{!charging && canPause && (
					<button
						className="secondary"
						type="button"
						onClick={() => {
							beam.skip();
							pause();
						}}
					>
						<Pause size={16} />
						Pause crawl
					</button>
				)}
				<button
					className={charging ? "black-skip" : "secondary"}
					type="button"
					aria-label="Skip intro"
					onClick={beam.skip}
				>
					{!charging && (
						<>
							<SkipForward size={15} /> Skip intro
						</>
					)}
				</button>
			</div>
			{(counting || cue === "Ready?") && (
				<div className="count-stage" key={cue}>
					<div className="count">{cue}</div>
				</div>
			)}
		</dialog>
	);
}
