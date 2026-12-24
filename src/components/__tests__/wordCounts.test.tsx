import { expect, test } from "bun:test";
import { load } from "cheerio";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PageInspector } from "../PageInspector";
import { PageTrack } from "../PageTrack";

test.each([
	[0, "0 words"],
	[1, "1 word"],
	[2, "2 words"],
])("a page of %i words is labelled %s by the inspector and the track", (wordCount, label) => {
	const page = { id: 1, url: "https://example.com/", details: { wordCount } };
	const inspector = renderToStaticMarkup(
		<PageInspector
			panel={createRef()}
			crawlId="crawl"
			following={false}
			result={undefined}
			onSelect={() => {}}
			captured={new Map()}
			page={page}
			empty=""
		/>,
	);
	expect(load(inspector)(".meta").text()).toBe(label);
	const track = renderToStaticMarkup(<PageTrack pages={[page]} />);
	expect(load(track)(".pulse").attr("title")).toBe(`https://example.com/ · ${label}`);
});
