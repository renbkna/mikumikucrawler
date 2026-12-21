// The wing extends to the right from the edge of the label at (0, 0).
export type BadgeArt = readonly { d: string; fill: string; outline: number }[];
export const wingArt: BadgeArt = [
	{
		d: "M0 -16 C17 -13 45 -22 66 -42 C70 -46 74 -44 73 -37 Q72 -17 54 -7 Q60 -8 66 -11 C70 -13 72 -10 70 -5 Q66 8 45 14 L52 14 Q58 14 55 19 C45 32 19 31 0 18 Z",
		fill: "#fffdf8",
		outline: 4.5,
	},
	{
		d: "M2 5 Q15 19 50 18 Q32 33 2 17 Z M23 10 Q51 8 68 -8 Q62 12 23 10 M31 -4 Q59 -14 70 -35 Q65 -9 31 -4",
		fill: "#ffd2e6",
		outline: 0,
	},
	{ d: "M2 -5 Q11 -8 25 -2 Q13 1 2 0M2 4 Q10 2 20 9 Q9 10 2 8", fill: "#ff9fc4", outline: 0 },
	{
		d: "M18 -46 Q20 -34 30 -33 Q19 -31 18 -20 Q16 -31 6 -33 Q16 -35 18 -46 Z",
		fill: "#fff27b",
		outline: 3.5,
	},
];
export const heartArt: BadgeArt = [
	{
		d: "M0 26 C-9 20 -29 6 -28 -9 C-27 -25 -10 -30 0 -18 C10 -30 27 -25 28 -9 C29 6 9 20 0 26 Z",
		fill: "#ff669f",
		outline: 4.8,
	},
	{ d: "M-24 -3 Q-19 6 -2 12 Q15 8 25 -8 Q23 5 0 23 Q-21 7 -24 -3Z", fill: "#df286c", outline: 0 },
	{
		d: "M-21 -10 Q-20 -19 -12 -18 Q-7 -17 -11 -14 Q-16 -14 -17 -9 Q-20 -5 -21 -10Z",
		fill: "#fff",
		outline: 0,
	},
	{ d: "M9 -16 Q10 -9 17 -8 Q10 -7 9 0 Q8 -7 1 -8 Q8 -9 9 -16Z", fill: "#fff8ba", outline: 0 },
];
