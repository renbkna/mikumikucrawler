// Inline drawings keep the inspector offline and the button labels accessible.
const heart = (
	<path
		d="M0 11C-3 9 -15 2 -12 -6C-10 -12 -3 -12 0 -7C4 -13 11 -11 12 -6C15 2 3 9 0 11Z"
		fill="#ff6398"
	/>
);
const star = <path d="M0 -12L4 -4L13 -3L6 3L8 12L0 8L-8 12L-6 3L-13 -3L-4 -4Z" fill="#fff372" />;
const shine = <path d="M0 -10Q1 -1 9 0Q1 1 0 10Q-1 1 -9 0Q-1 -1 0 -10Z" fill="#fff372" />;
const headphones = (
	<g>
		<path d="M10 36V28A22 22 0 0 1 54 28V36" strokeWidth="12" />
		<path d="M10 36V28A22 22 0 0 1 54 28V36" stroke="#52efdc" strokeWidth="5" />
		<path d="M17 13Q21 8 29 7" stroke="white" strokeWidth="2.6" />
		<g fill="#ff73a3">
			<path d="M8 30Q3 31 4 41L6 48Q8 54 13 54L19 52L14 29Z" />
			<path d="M56 30Q61 31 60 41L58 48Q56 54 51 54L45 52L50 29Z" />
		</g>
		<g fill="#674c75" strokeWidth="3.5">
			<rect x="13" y="26" width="10" height="31" rx="5" transform="rotate(-12 18 42)" />
			<rect x="41" y="26" width="10" height="31" rx="5" transform="rotate(12 46 42)" />
		</g>
		<path d="M8 36v4m48 -4v4" stroke="white" strokeWidth="2.6" />
	</g>
);
const wing = (
	<g>
		<path d="M26 44C14 47 7 42 9 36Q1 31 3 22Q14 26 24 24" fill="#fffaf0" />
		<path d="M10 35L18 36" strokeWidth="3" />
	</g>
);
const art = {
	music: (
		<g>
			{headphones}
			<g className="ear-heart" transform="translate(32 31) scale(.71)">
				{heart}
			</g>
		</g>
	),
	muted: (
		<g>
			{headphones}
			<path d="M9 55L55 9" strokeWidth="11" />
			<path d="M9 55L55 9" stroke="#ff6398" strokeWidth="5" />
		</g>
	),
	folder: (
		<g>
			<path d="M5 48V14Q5 9 10 9H23L30 16H52Q57 16 57 21V45Z" fill="#179fba" />
			<g className="folder-note">
				<path d="M14 33L10 17L46 8L52 29Z" fill="#fffaf0" strokeWidth="3.4" />
				<path d="M21 21l17 -4" stroke="#f55092" strokeWidth="3" />
			</g>
			<path d="M12 55Q8 55 7 50L3 25H61L56 50Q55 55 51 55Z" fill="#53efdc" />
			<path d="M10 44Q31 54 55 41L53 52H12Z" stroke="none" fill="#19c3bd" />
			<path d="M10 30h10" stroke="white" strokeWidth="3" />
			<g transform="translate(32 40) scale(.91)" strokeWidth="3.8">
				{heart}
			</g>
			<path d="M26 37q1 -3 3 -2" stroke="white" strokeWidth="2.3" />
		</g>
	),
	mixer: (
		<g>
			<path d="M13 8V56M32 8V56M51 8V56" strokeWidth="5" />
			<g className="mix-a">
				<rect x="5" y="14" width="16" height="15" rx="5" fill="#53efdc" />
				<path d="M11 19h4" stroke="white" strokeWidth="3" />
			</g>
			<g className="mix-b">
				<rect x="43" y="22" width="16" height="15" rx="5" fill="#fff372" />
				<path d="M49 27h4" stroke="white" strokeWidth="3" />
			</g>

			<g className="mix-heart" transform="translate(32 44) scale(.93)">
				{heart}
			</g>
		</g>
	),
	web: (
		<g>
			<circle cx="30" cy="33" r="25" fill="#64f4e3" />
			<path d="M9 43A26 26 0 0 0 52 21A35 35 0 0 1 9 43Z" fill="#19b3cf" stroke="none" />
			<g strokeWidth="3.1">
				<ellipse cx="30" cy="33" rx="11" ry="25" />
				<path d="M6 33H54M12 16Q30 27 48 16M12 50Q30 39 48 50" />
			</g>
			<g transform="translate(47 17) rotate(10) scale(1.11)" strokeWidth="3.45">
				{heart}
			</g>
			<path d="M40 14q0 -4 4 -3" stroke="#fff" strokeWidth="2.7" />
		</g>
	),
	gear: (
		<g>
			<path
				d="M25 5H39L41 13L46 16L54 14L61 26L55 32L55 36L60 42L53 53L45 51L40 54L39 60H25L24 54L19 51L11 53L4 42L9 36V30L3 25L10 13L18 15L23 12Z"
				fill="#53efdc"
				transform="translate(2 1) scale(.94)"
			/>
			<circle cx="32" cy="32" r="13.8" fill="#fffaf0" />
			<circle cx="32" cy="32" r="6.4" fill="#fa639c" strokeWidth="3.2" />
		</g>
	),
	beam: (
		<g>
			<g className="beam-wing">{wing}</g>
			<g transform="translate(80 0) scale(-1 1)">
				<g className="beam-wing">{wing}</g>
			</g>
			<path d="M40 57C30 51 12 38 18 24Q25 9 40 20Q55 9 62 24C68 38 50 51 40 57Z" fill="#ff699d" />
			<path
				d="M20 31Q32 47 48 42Q55 40 60 33Q55 43 40 54Q22 40 20 31Z"
				stroke="none"
				fill="#e42a73"
			/>
			<g transform="translate(40 33.5) scale(.83)" strokeWidth="3.2">
				{star}
			</g>
			<path d="M24 28Q24 23 30 22" stroke="white" strokeWidth="3.7" />
			<path
				className="rays"
				d="M40 10V4M30 11L26 6M50 11L54 6"
				stroke="#fff372"
				strokeWidth="3.6"
			/>
		</g>
	),
	quick: (
		<g>
			<path d="M36 5L7 36H28L20 59L57 23H36L46 5Z" fill="#ff6398" />
			<path d="M19 30L34 14" stroke="#ffecf6" strokeWidth="3.5" />
			<path d="M43 32L28 48L32 36H39Z" fill="#d0135d" stroke="none" />
			<path d="M6 20l10 -11m30 45 11 -12" strokeWidth="3.8" />
		</g>
	),
	record: (
		<g>
			<g className="disc">
				<circle cx="31" cy="33" r="26" fill="#452039" />
				<path d="M11 31Q12 21 21 16M51 35Q50 45 41 50" stroke="#ff93bf" strokeWidth="3.2" />
				<path d="M15 34Q15 27 19 24M47 32Q47 39 43 42" stroke="#fff" strokeWidth="2.1" />
				<circle cx="31" cy="33" r="10.6" fill="#53efdc" stroke="none" />
				<circle cx="31" cy="33" r="3" fill="#381830" stroke="none" />
			</g>
			<g transform="translate(48 14) scale(1.35)" strokeWidth="2.35">
				{shine}
			</g>
		</g>
	),
	depth: (
		<g>
			<path d="M32 19V31M13 42V31H51V42" strokeWidth="5" />
			<rect x="19" y="4" width="26" height="18" rx="6" fill="#53efdc" />
			<path d="M26 10H33" stroke="white" strokeWidth="3" />
			<rect x="4" y="40" width="18" height="18" rx="5" fill="#fff372" />
			<g transform="translate(49 49) scale(.95)">{heart}</g>
		</g>
	),
	clock: (
		<g>
			<path d="M32 12V6M24 5H40M47 17L52 12" strokeWidth="6" />
			<circle cx="32" cy="36" r="23" fill="#ff7aab" />
			<circle cx="32" cy="36" r="17" stroke="none" fill="#fffaf0" />
			<path d="M32 23V36L43 41" strokeWidth="4.3" />
			<circle cx="32" cy="36" r="3.5" fill="#381830" stroke="none" />
			<path d="M5 23H12M3 32H9M6 41H10" strokeWidth="3.2" />
		</g>
	),
	stats: (
		<g>
			<path d="M5 56H59M8 55V34H20V55" fill="#53efdc" />
			<path d="M26 55V24H38V55Z" fill="#ff7bae" />
			<path d="M44 55V11H56V55Z" fill="#fff372" />
			<path d="M9 55H55" strokeWidth="4" />
			<g transform="translate(15 14) scale(.91)">{shine}</g>
		</g>
	),
	save: (
		<g>
			<path d="M10 5H45L58 18V54Q58 59 53 59H11Q6 59 6 54V10Q6 5 10 5Z" fill="#53efdc" />
			<path d="M18 5H44V22H18Z" fill="#fffaf0" />
			<path d="M36 10V17" strokeWidth="4.5" />
			<path d="M15 58V35Q15 31 19 31H45Q49 31 49 35V58Z" fill="#fffaf0" />
			<g transform="translate(32 45) scale(.77)" strokeWidth="4">
				{heart}
			</g>
		</g>
	),
	download: (
		<g>
			<rect x="5" y="36" width="54" height="22" rx="5" fill="#53efdc" />
			<path d="M23 5H41V21H54L32 44L10 21H23Z" fill="#fff372" />
			<path d="M29 12V23" stroke="white" strokeWidth="3.6" />
			<path d="M43 50H50" strokeWidth="4" />
		</g>
	),
	pages: (
		<g>
			<rect
				x="8"
				y="11"
				width="35"
				height="46"
				rx="5"
				transform="rotate(-9 26 34)"
				fill="#ff7aac"
			/>
			<path d="M22 5H42L56 19V49Q56 54 51 54H22Q17 54 17 49V10Q17 5 22 5Z" fill="#fffaf0" />
			<path d="M42 5V19H56" fill="#fff372" />
			<path d="M26 28H46M26 37H43" strokeWidth="4" />
			<path d="M26 45H34" stroke="#ed4786" strokeWidth="3" />
		</g>
	),
	alert: (
		<g>
			<path d="M26 10Q32 -1 38 10L60 48Q64 56 54 56H10Q0 56 4 48Z" fill="#fff372" />
			<path d="M8 48H56L58 51Q58 54 54 54H10Q6 54 6 51Z" fill="#ffbd51" stroke="none" />
			<path d="M32 21V34" strokeWidth="7" />
			<circle cx="32" cy="44" r="3.7" fill="#381830" stroke="none" />
		</g>
	),
	activity: (
		<g>
			<path d="M6 28V36M19 18V46M32 6V58M45 15V49M58 25V39" strokeWidth="9" />
			<path d="M6 28V36M45 15V49" stroke="#53efdc" strokeWidth="3.6" />
			<path d="M19 18V46M58 25V39" stroke="#ff73a7" strokeWidth="3.6" />
			<path d="M32 6V58" stroke="#fff372" strokeWidth="3.6" />
		</g>
	),
	inspect: (
		<g>
			<path d="M3 34Q32 -5 61 34Q32 72 3 34Z" fill="white" />
			<circle cx="32" cy="34" r="16.5" fill="#fa639c" strokeWidth="3.5" />
			<circle cx="32" cy="34" r="11.5" fill="#57203e" stroke="none" />
			<path
				d="M32 23L35 30L43 31L37 36L39 44L32 40L25 44L27 36L21 31L29 30Z"
				fill="white"
				stroke="none"
			/>
			<path d="M32 6V12M13 12L17 17M51 12L47 17" />
		</g>
	),
	reader: (
		<g>
			<path d="M3 16Q17 11 32 19Q47 11 61 16V56Q46 51 32 59Q16 51 3 56Z" fill="#ff75a5" />
			<path d="M7 8Q20 5 32 14V52Q19 43 7 47ZM57 8Q44 5 32 14V52Q45 43 57 47Z" fill="#fffdf8" />
			<path d="M14 21l10 2m-10 8l10 2" strokeWidth="3.6" />
			<path d="M40 11Q46 8 51 8V33L45 28L40 34Z" fill="#53efdc" strokeWidth="3.2" />
		</g>
	),
	links: (
		<g strokeWidth="14" transform="rotate(-42 32 32)">
			<path d="M26 20H15a12 12 0 0 0 0 24h11M38 20h11a12 12 0 0 1 0 24H38" />
			<path d="M26 20H15a12 12 0 0 0 0 24h11" stroke="#53efdc" strokeWidth="6" />
			<path d="M38 20h11a12 12 0 0 1 0 24H38" stroke="#ff73a3" strokeWidth="6" />
			<path d="M20 32H44" strokeWidth="6" />
		</g>
	),
	search: (
		<g>
			<path d="M40 40L55 55" strokeWidth="17" />
			<path d="M40 40L55 55" stroke="#ff72a1" strokeWidth="8" />
			<circle cx="26" cy="26" r="22" fill="#53efdc" />
			<circle cx="26" cy="26" r="15" fill="#fffdf8" strokeWidth="3" />
			<g transform="translate(26 26) scale(.8)">{shine}</g>
		</g>
	),
	copy: (
		<g>
			<rect x="6" y="14" width="38" height="45" rx="6" fill="#53efdc" />
			<rect x="20" y="5" width="38" height="44" rx="6" fill="#fffdf8" />
			<g transform="translate(39 28) scale(.92)">{heart}</g>
		</g>
	),
	follow: (
		<g>
			<path
				d="M12 12Q-5 32 12 52M52 12Q69 32 52 52M19 19Q8 32 19 45M45 19Q56 32 45 45"
				strokeWidth="5"
			/>
			<g transform="translate(32 32) scale(.87)">{heart}</g>
		</g>
	),
	terminal: (
		<g>
			<rect x="4" y="8" width="56" height="48" rx="7" fill="#452039" />
			<rect x="4" y="8" width="56" height="12" rx="5" fill="#ff85b4" />
			<path d="M15 29L25 37L15 45" stroke="#53efdc" strokeWidth="5" />
			<path d="M33 45H47" stroke="white" strokeWidth="5" />
		</g>
	),
	media: (
		<g>
			<rect x="5" y="8" width="54" height="47" rx="7" fill="#6fe8ef" />
			<circle cx="43" cy="22" r="6.7" fill="#fff372" strokeWidth="3" />
			<path d="M5 45L21 23L35 41L45 33L59 46V48Q59 55 52 55H12Q5 55 5 48Z" fill="#ff8ab4" />
			<path d="M14 37L21 27L28 36L22 34L19 37Z" stroke="none" fill="#fff" />
		</g>
	),
	code: (
		<g>
			<rect x="4" y="7" width="56" height="50" rx="7" fill="#452039" />
			<path d="M4 21V14Q4 7 11 7H53Q60 7 60 14V21Z" fill="#53efdc" />
			<path d="M21 31L13 38L21 45M43 31L51 38L43 45M35 28L29 48" stroke="#fffaf0" />
			<circle cx="13" cy="14" r="2.4" fill="#381830" stroke="none" />
			<circle cx="21" cy="14" r="2.4" fill="#381830" stroke="none" />
		</g>
	),
	robot: (
		<g>
			<path d="M32 10V22M4 32V44M60 32V44" strokeWidth="6" />
			<rect x="9" y="20" width="46" height="36" rx="10" fill="#53efdc" />
			<rect x="14" y="27" width="36" height="20" rx="9" fill="#421f3d" stroke="none" />
			<path d="M23 34V40M35 37L41 34M35 37L41 40" stroke="white" strokeWidth="4.6" />
			<g transform="translate(32 10) scale(.75)" strokeWidth="4.4">
				{heart}
			</g>
		</g>
	),
};

export function Sticker({ name, size = 24 }: { name: keyof typeof art; size?: number }) {
	const width = name === "beam" ? 80 : 64;
	return (
		<svg
			className="sticker"
			data-art={name}
			aria-hidden="true"
			focusable="false"
			width={(size * width) / 64}
			height={size}
			viewBox={`0 0 ${width} 64`}
			fill="none"
			stroke="var(--ink)"
			strokeWidth={4}
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			{art[name]}
		</svg>
	);
}
