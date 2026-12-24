import { expect, test } from "bun:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { CrawlerForm } from "../CrawlerForm";

test("uses native form submission for the primary crawl action", () => {
	const markup = renderToStaticMarkup(
		<CrawlerForm
			target="https://example.com/"
			setTarget={() => undefined}
			canStart={true}
			onStart={() => undefined}
			onConfigure={() => undefined}
		/>,
	);

	expect(markup).toStartWith("<form");
	expect(markup).toContain('type="submit"');
	expect(markup).toContain("Miku Miku Beam!");
});

test.each([
	["", true, true],
	["   ", true, true],
	["example.com", true, false],
	["example.com", false, true],
	["ftp://invalid", true, false],
] as const)("launch availability for target %p and canStart=%p", (target, canStart, disabled) => {
	const $ = load(
		renderToStaticMarkup(
			<CrawlerForm
				target={target}
				canStart={canStart}
				setTarget={() => {}}
				onStart={() => {}}
				onConfigure={() => {}}
			/>,
		),
	);
	expect($("#target-url").is("[readonly]")).toBe(!canStart);
	expect($("#target-url").attr("spellcheck")).toBe("false");
	expect($(".launch-actions button:is(:disabled,[aria-disabled=true])")).toHaveLength(
		disabled ? 2 : 0,
	);
	expect($("[role=alert], #target-url[aria-invalid], #target-url[aria-describedby]")).toHaveLength(
		0,
	);
});
