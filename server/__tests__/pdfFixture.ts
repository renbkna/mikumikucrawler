import { deflateSync } from "node:zlib";

type AddObject = (body: string) => string;
/** Adds the font's objects to the file and returns the reference that pages use. */
type PdfFont = (add: AddObject) => string;

const latinFont =
	(name: string): PdfFont =>
	(add) =>
		add(`<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`);

/** A Chinese or Japanese font as many office programs write it: not embedded, with a named character map. */
export const cjkFont =
	(encoding: string, ordering: string): PdfFont =>
	(add) => {
		const descriptor = add(
			"<< /Type /FontDescriptor /FontName /MS-Mincho /Flags 4 /FontBBox [0 -137 1000 859] /ItalicAngle 0 /Ascent 859 /Descent -140 /CapHeight 709 /StemV 80 >>",
		);
		const characters = add(
			`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /MS-Mincho /CIDSystemInfo << /Registry (Adobe) /Ordering (${ordering}) /Supplement 2 >> /DW 1000 /FontDescriptor ${descriptor} >>`,
		);
		return add(
			`<< /Type /Font /Subtype /Type0 /BaseFont /MS-Mincho /Encoding /${encoding} /DescendantFonts [${characters}] >>`,
		);
	};

/**
 * A small valid PDF. Each entry of `pages` holds the drawing operators of one page.
 * F1 is Helvetica and F2 is Helvetica-Bold unless `fonts` names others.
 */
export function pdfDocument(
	pages: string[],
	fonts: Record<string, PdfFont> = {
		F1: latinFont("Helvetica"),
		F2: latinFont("Helvetica-Bold"),
	},
) {
	const catalog = "<< /Type /Catalog /Pages 2 0 R >>";
	const objects = [catalog, "the page tree, once its pages are known"];
	const add: AddObject = (body) => `${objects.push(body)} 0 R`;
	const resources = Object.entries(fonts)
		.map(([name, font]) => `/${name} ${font(add)}`)
		.join(" ");
	// Pages with the same drawing share one stream, so a long document stays a small file.
	const streams = new Map<string, string>();
	const kids = pages.map((page) => {
		let stream = streams.get(page);
		if (!stream) {
			const data = deflateSync(Buffer.from(page, "latin1")).toString("latin1");
			stream = add(`<< /Length ${data.length} /Filter /FlateDecode >>\nstream\n${data}\nendstream`);
			streams.set(page, stream);
		}
		return add(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << ${resources} >> >> /Contents ${stream} >>`,
		);
	});
	objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;

	let file = "%PDF-1.4\n";
	const offsets = objects.map((body, index) => {
		const offset = file.length;
		file += `${index + 1} 0 obj\n${body}\nendobj\n`;
		return `${String(offset).padStart(10, "0")} 00000 n \n`;
	});
	const size = objects.length + 1;
	return Buffer.from(
		`${file}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${file.length}\n%%EOF\n`,
		"latin1",
	);
}

/** One page with a single line of text. */
export const pdfPage = (text: string) => `BT /F1 12 Tf 72 700 Td (${text}) Tj ET`;

/** A map or CAD sheet: seconds of parsing in a file of a few kilobytes, and almost no text. */
export const drawingPdf = () =>
	pdfDocument(Array(60).fill(`${"10 10 m 20 20 l S\n".repeat(200_000)} ${pdfPage("Map")}`));
