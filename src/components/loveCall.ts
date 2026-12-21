// Seconds on the bundled audio. Keep the two name hits as separate layout states.
const FIRST_COUNT = 5.14;
const cuts = [
	[0, "Charging"],
	[FIRST_COUNT, "1"],
	[6.42, "2"],
	[7.65, "3"],
	[8.9, "Ready?"],
	[9.55, "Miku"],
	[9.86, "Miku Miku"],
	[10.22, "Beam!"],
] as const;
export type Cue = (typeof cuts)[number][1];
// Cut directly to the running monitor. Playback carries on underneath.
export function shotAt(seconds: number) {
	return seconds >= 11.1 ? undefined : cuts.findLast(([start]) => seconds >= start);
}
