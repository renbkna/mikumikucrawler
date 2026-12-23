import { describe, expect, test } from "bun:test";
import { analyzeContent } from "../analysisUtils.js";

describe("content analysis", () => {
	test("derives the three page metrics consumed by recovery and the UI", () => {
		expect(analyzeContent("   ")).toEqual({
			wordCount: 0,
			readingTime: 0,
			language: "unknown",
		});

		const result = analyzeContent(
			"English is a West Germanic language in the Indo-European language family, whose speakers, called Anglophones, originated in early medieval England. The namesake of the language is the Angles, one of the ancient Germanic peoples that migrated to the island of Great Britain.",
		);
		expect(result).toEqual({
			wordCount: 42,
			readingTime: 1,
			language: "en",
		});
	});
});

test.each([
	[199, 1],
	[200, 1],
	[201, 2],
	[400, 2],
	[401, 3],
])("rounds reading time up for %i words", (words, minutes) => {
	expect(analyzeContent(" lyric\t".repeat(words))).toMatchObject({
		wordCount: words,
		readingTime: minutes,
	});
});

// Dictionaries differ between Unicode versions, so a count is compared with a range. A reader
// finds one word in about two characters of Japanese or Chinese and four of Thai.
test.each([
	[
		"Japanese",
		"図書館には日本の歴史や文化について書かれた本がたくさんあります。子どもたちも自由に本を読むことができます。",
		[15, 40],
	],
	[
		"Chinese",
		"市图书馆每天向所有读者开放，您可以在这里借阅书籍，查找资料，了解这座城市的历史和文化。",
		[15, 35],
	],
	[
		"Thai",
		"ห้องสมุดประชาชนเปิดให้บริการทุกวันเพื่อให้เด็กและผู้ใหญ่สามารถอ่านหนังสือและเรียนรู้ประวัติศาสตร์ของเมืองได้",
		[15, 35],
	],
] as const)(
	"counts the words of %s, which has no spaces between them",
	(_, text, [least, most]) => {
		const { wordCount } = analyzeContent(text);
		expect(wordCount).toBeGreaterThanOrEqual(least);
		expect(wordCount).toBeLessThanOrEqual(most);
		const article = analyzeContent(text.repeat(100));
		expect(article.wordCount).toBeGreaterThanOrEqual(least * 100);
		expect(article.readingTime).toBe(Math.ceil(article.wordCount / 200));
	},
);

test("a mixed text counts both of its parts, and spaced scripts count by their spaces", () => {
	expect(analyzeContent("Hatsune Miku 音楽 is a state-of-the-art voice — 100%").wordCount).toBe(9);
	expect(analyzeContent("우리 마을 도서관에서는 누구나 책을 빌릴 수 있고").wordCount).toBe(8);
	expect(analyzeContent("В городской библиотеке, каждый читатель").wordCount).toBe(5);
});

// Real sentences exercise the language identifiers returned by the detector.
test.each([
	[
		"ar",
		"تقدم المكتبة العامة مجموعة واسعة من الكتب والمجلات باللغة العربية، وتفتح أبوابها لجميع القراء في كل يوم من أيام الأسبوع.",
	],
	[
		"no",
		"På biblioteket kan du låne bøker og lese aviser. Hvis du ikke finner det du leter etter, kan du spørre en av de ansatte om hjelp.",
	],
	[
		"no",
		"På biblioteket kan du låne bøker og lese aviser. Dersom du ikkje finn det du leitar etter, kan du spørje ein av dei tilsette om hjelp.",
	],
	[
		"es",
		"Los lectores pueden encontrar todos los libros de la biblioteca en el catálogo en línea y solicitar una copia de cualquier obra disponible.",
	],
	[
		"fr",
		"La bibliothèque de notre quartier est ouverte tous les jours de la semaine et permet aux enfants de découvrir de nouveaux livres.",
	],
	[
		"de",
		"In der öffentlichen Bibliothek können die Besucher jeden Tag Bücher ausleihen und sich über die Geschichte der Stadt informieren.",
	],
	[
		"it",
		"La biblioteca comunale offre ai cittadini la possibilità di consultare i giornali e prendere in prestito i libri che desiderano leggere.",
	],
	[
		"pt",
		"A biblioteca da cidade está aberta todos os dias da semana para que as crianças e os adultos possam escolher os livros que desejam ler.",
	],
	[
		"ru",
		"В городской библиотеке каждый читатель может найти интересную книгу и узнать больше об истории своего города.",
	],
	[
		"ja",
		"図書館には日本の歴史や文化について書かれた本がたくさんあります。子どもたちも自由に本を読むことができます。",
	],
	["zh", "市图书馆每天向所有读者开放，您可以在这里借阅书籍，查找资料，了解这座城市的历史和文化。"],
	[
		"ko",
		"우리 마을 도서관에서는 누구나 책을 빌릴 수 있고 어린이들을 위한 다양한 문화 행사에도 참여할 수 있습니다.",
	],
	[
		"nl",
		"In de bibliotheek van de stad kunnen alle kinderen boeken lenen en meer te weten komen over de geschiedenis van hun eigen omgeving.",
	],
	[
		"pl",
		"W bibliotece miejskiej można wypożyczyć książki i przeczytać najnowsze czasopisma oraz dowiedzieć się więcej o historii naszego miasta.",
	],
	[
		"tr",
		"Şehir kütüphanesinde herkes kitap ödünç alabilir ve çocuklar için düzenlenen etkinliklere ücretsiz olarak katılabilir.",
	],
	[
		"vi",
		"Thư viện thành phố mở cửa hàng ngày để mọi người có thể đọc sách và tìm hiểu thêm về lịch sử của đất nước.",
	],
	["th", "ห้องสมุดประชาชนเปิดให้บริการทุกวันเพื่อให้เด็กและผู้ใหญ่สามารถอ่านหนังสือและเรียนรู้ประวัติศาสตร์ของเมืองได้"],
	[
		"id",
		"Perpustakaan ini menyediakan berbagai macam buku yang dapat dipinjam oleh masyarakat untuk meningkatkan pengetahuan dan pendidikan anak-anak di Indonesia.",
	],
	[
		"cs",
		"V městské knihovně si můžete vypůjčit knihy a přečíst si nejnovější zprávy o kulturních akcích v našem městě.",
	],
	[
		"el",
		"Η δημοτική βιβλιοθήκη είναι ανοιχτή κάθε μέρα και προσφέρει βιβλία για την ιστορία και τον πολιτισμό της πόλης μας.",
	],
	[
		"he",
		"הספרייה העירונית פתוחה לקהל הרחב בכל ימות השבוע ומציעה מגוון רחב של ספרים לילדים ולמבוגרים.",
	],
	[
		"sv",
		"I Sverige har alla människor rätt att säga vad de tycker och att delta i samhället på lika villkor. Det gäller både barn och vuxna.",
	],
	[
		"hu",
		"A városi könyvtár minden olvasó számára lehetőséget biztosít arra, hogy megismerje a város történetét és kultúráját.",
	],
	[
		"fi",
		"Kaupungin kirjastossa voi lainata kirjoja ja lukea sanomalehtiä. Henkilökunta auttaa löytämään tietoa kaupungin historiasta.",
	],
	[
		"da",
		"På biblioteket kan du låne bøger og læse aviser. Hvis du ikke kan finde det, du leder efter, kan du spørge en af medarbejderne.",
	],
] as const)("identifies %s in extracted text", (expected, text) => {
	expect(analyzeContent(text).language).toBe(expected);
});
