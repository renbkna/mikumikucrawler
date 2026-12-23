/** Subtrees that cannot contribute article text. Discovery and Source still use the full document. */
export const INACTIVE_CONTENT =
	'script,style,noscript,template,title,[hidden],[inert],[aria-hidden="true" i],[aria-busy="true" i],[role="progressbar" i],[role="status" i]';

export function hiddenInlineStyle(style: string): boolean {
	return /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0*)?)\s*(?:!\s*important\s*)?(?:;|$)/i.test(
		style,
	);
}
