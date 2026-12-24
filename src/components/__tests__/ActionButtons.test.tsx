import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ActionButtons } from "../ActionButtons";

function renderActions(storedPageCount: number, canExport: boolean, showDetails = false): string {
	return renderToStaticMarkup(
		<ActionButtons
			storedPageCount={storedPageCount}
			canExport={canExport}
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
			const markup = renderActions(1, true, expanded);
			expect(markup).toContain(label);
			expect(markup).toContain(`aria-expanded="${expanded}"`);
		}
	});
	test("counts the saved pages on Export, also when it is not available", () => {
		const disabled = 'aria-disabled="true"';
		const populated = renderActions(350, true);
		expect(populated).toContain(">350</span>");
		expect(populated).not.toContain(disabled);

		const deleted = renderActions(350, false);
		expect(deleted).toContain(">350</span>");
		expect(deleted).toContain(disabled);

		const empty = renderActions(0, false);
		expect(empty).toContain(disabled);
		expect(empty).not.toContain(">0</span>");
	});
});
