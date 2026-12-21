import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ActionButtons } from "../ActionButtons";

function renderActions(storedPageCount: number, showDetails = false): string {
	return renderToStaticMarkup(
		<ActionButtons
			storedPageCount={storedPageCount}
			onExport={() => {}}
			showDetails={showDetails}
			setShowDetails={() => {}}
		/>,
	);
}

describe("ActionButtons", () => {
	test("stats labels and expansion state agree", () => {
		for (const [expanded, label] of [
			[false, "Show stats"],
			[true, "Hide stats"],
		] as const) {
			const markup = renderActions(1, expanded);
			expect(markup).toContain(label);
			expect(markup).toContain(`aria-expanded="${expanded}"`);
		}
	});
	test("uses the durable page count for export availability and its badge", () => {
		const populated = renderActions(350);
		expect(populated).toContain(">350</span>");
		expect(populated).not.toContain("disabled");

		const empty = renderActions(0);
		expect(empty).toContain("disabled");
		expect(empty).not.toContain(">0</span>");
	});
});
