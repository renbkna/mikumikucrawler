import { htmlLanguage } from "@codemirror/lang-html";
import { jsonLanguage } from "@codemirror/lang-json";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";

export function createSourceEditor(parent: HTMLElement, source: string, html: boolean) {
	const view = new EditorView({
		parent,
		doc: source,
		extensions: [
			EditorState.readOnly.of(true),
			EditorState.lineSeparator.of("\n"),
			EditorView.editable.of(false),
			EditorView.contentAttributes.of({ tabindex: "0", "aria-label": "Stored source" }),
			lineNumbers(),
			EditorView.lineWrapping,
			html ? htmlLanguage : jsonLanguage,
			syntaxHighlighting(defaultHighlightStyle),
			search({ top: true }),
			keymap.of(searchKeymap),
		],
	});
	// CodeMirror selects Find on mount without scrolling the surrounding inspector.
	// Listen on the editor itself so the toolbar and keyboard shortcut share the same reveal.
	view.dom.addEventListener("focusin", ({ target }) => {
		if (target instanceof HTMLInputElement) target.scrollIntoView({ block: "nearest" });
	});
	return { find: () => openSearchPanel(view), destroy: () => view.destroy() };
}
