import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { createDeflate, deflateSync } from "node:zlib";

type AddObject = (body: string) => string;
/** Adds the font's objects to the file and returns the reference that pages use. */
type PdfFont = (add: AddObject) => string;

/** A font every PDF reader has. `letters` replaces the letters from "a" onwards. */
export const standardFont =
	(name: string, letters = ""): PdfFont =>
	(add) => {
		const names = Array.from(
			letters,
			(letter) => `/uni${letter.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`,
		);
		return add(
			`<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [97 ${names.join(" ")}] >> >>`,
		);
	};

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

const DEFAULT_FONTS = { F1: standardFont("Helvetica"), F2: standardFont("Helvetica-Bold") };

const stream = (operators: string | Buffer, entries = "") => {
	const deflated =
		typeof operators === "string" ? deflateSync(Buffer.from(operators, "latin1")) : operators;
	const data = deflated.toString("latin1");
	return `<< ${entries} /Length ${data.length} /Filter /FlateDecode >>\nstream\n${data}\nendstream`;
};

/**
 * A small valid PDF. Each entry of `pages` holds the drawing operators of one page. A buffer holds
 * them already deflated.
 * F1 is Helvetica and F2 is Helvetica-Bold unless `fonts` names others. A page draws an entry of
 * `forms`, a drawing kept apart from the page, with `/Name Do`.
 */
export function pdfDocument(
	pages: Array<string | Buffer>,
	{
		fonts = DEFAULT_FONTS,
		forms = {},
	}: { fonts?: Record<string, PdfFont>; forms?: Record<string, string> } = {},
) {
	const catalog = "<< /Type /Catalog /Pages 2 0 R >>";
	const objects = [catalog, "the page tree, once its pages are known"];
	const add: AddObject = (body) => `${objects.push(body)} 0 R`;
	const fontNames = Object.entries(fonts).map(([name, font]) => `/${name} ${font(add)}`);
	const fontResources = `/Font << ${fontNames.join(" ")} >>`;
	const formNames = Object.entries(forms).map(([name, operators]) => {
		const entries = `/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << ${fontResources} >>`;
		return `/${name} ${add(stream(operators, entries))}`;
	});
	const resources = `<< ${fontResources} /XObject << ${formNames.join(" ")} >> >>`;
	// Pages with the same drawing share one stream, so a long document stays a small file.
	const streams = new Map<string | Buffer, string>();
	const kids = pages.map((page) => {
		const content = streams.get(page) ?? add(stream(page));
		streams.set(page, content);
		return add(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${resources} /Contents ${content} >>`,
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
export const drawingPdf = (sheets = 60) =>
	pdfDocument(Array(sheets).fill(`${"10 10 m 20 20 l S\n".repeat(200_000)} ${pdfPage("Map")}`));

/** One line of text and `mebibytes` of blanks after it, in a file a thousand times smaller. */
export async function inflatingPdf(mebibytes: number) {
	const blanks = Array(mebibytes).fill(Buffer.alloc(2 ** 20, " "));
	const operators = Readable.from([Buffer.from(pdfPage("Text")), ...blanks]);
	return pdfDocument([await buffer(operators.pipe(createDeflate()))]);
}
