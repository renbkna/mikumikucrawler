import { useEffect, useRef, useState } from "react";
import { Sticker } from "./Sticker";

import type { createSourceEditor } from "./sourceEditor";

type Editor = ReturnType<typeof createSourceEditor>;

export default function SourceView({ source, html }: { source: string; html: boolean }) {
	const host = useRef<HTMLDivElement>(null);
	const [state, setState] = useState<
		{ type: "loading" } | { type: "ready"; editor: Editor } | { type: "failed"; message: string }
	>({ type: "loading" });
	const [report, setReport] = useState("");
	useEffect(() => {
		const parent = host.current;
		if (!parent) return;
		let disposed = false;
		let editor: Editor | undefined;
		void import("./sourceEditor")
			.then(({ createSourceEditor }) => {
				if (disposed) return;
				editor = createSourceEditor(parent, source, html);
				setState({ type: "ready", editor });
			})
			.catch((error: unknown) => {
				if (!disposed)
					setState({
						type: "failed",
						message: error instanceof Error ? error.message : String(error),
					});
			});
		return () => {
			disposed = true;
			editor?.destroy();
		};
	}, [source, html]);

	async function copy() {
		try {
			await navigator.clipboard.writeText(source);
			setReport("Copied");
		} catch {
			setReport("Copy failed");
		}
	}
	return (
		<div className="source">
			<div className="source-actions">
				<button
					type="button"
					disabled={state.type !== "ready"}
					onClick={state.type === "ready" ? state.editor.find : undefined}
				>
					<Sticker name="search" size={19} />
					Find
				</button>
				<button type="button" onClick={copy}>
					<Sticker name="copy" size={19} />
					Copy source
				</button>
				<output>{report}</output>
			</div>
			{state.type === "failed" ? (
				<>
					<p role="alert">Source editor unavailable. Showing plain text. {state.message}</p>
					<pre className="whitespace-pre-wrap wrap-anywhere">{source}</pre>
				</>
			) : (
				<>
					{state.type === "loading" && <p role="status">Opening source…</p>}
					<div className="source-editor" ref={host} />
				</>
			)}
		</div>
	);
}
