import { expect, setDefaultTimeout, test } from "bun:test";
import { redirect, renderOnce, SITE, type SiteRoute } from "./crawlFixture.js";

// Which requests of a rendered page reach a server, and which never do.
// Real Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

const html = (body: string) =>
	new Response(`<!doctype html><title>App</title><main></main>${body}`, {
		headers: { "content-type": "text/html; charset=utf-8" },
	});

const SHOW = 'const show = (text) => { document.querySelector("main").textContent = text; };';

test("a page's own scripts may send data, and nothing else of a page may change a site", async () => {
	const echo: SiteRoute = async ({ method, text }) => new Response(`${method} ${await text()}`);
	const { text, requested } = await renderOnce({
		"/": () =>
			html(`<script>
				${SHOW}
				const ask = (method, path) => new Promise((resolve) => {
					const request = new XMLHttpRequest();
					request.open(method, path);
					request.onload = () => resolve(request.responseText);
					request.onerror = () => resolve("refused");
					request.send("page=3");
				});
				navigator.sendBeacon("/beacon", "seen");
				Promise.all([
					fetch("/post", { method: "POST", body: "page=2" }).then((answer) => answer.text()),
					ask("PUT", "/put"),
					ask("PATCH", "/patch"),
					fetch("/delete", { method: "DELETE" }).catch(() => "refused"),
				]).then((answers) => show(answers.join(", ")));
			</script>`),
		"/post": echo,
		"/put": echo,
		"/patch": echo,
		"/delete": echo,
		"/beacon": echo,
	});
	expect(text).toBe("POST page=2, PUT page=3, refused, refused");
	expect(requested.toSorted()).toEqual(["/", "/post", "/put"]);
});

test("images, fonts and videos are never downloaded, and a page is not held up by that", async () => {
	const { text, requested } = await renderOnce({
		"/": () =>
			html(`<style>@font-face { font-family: Miku; src: url("/miku.woff2"); }</style>
				<script>
					${SHOW}
					const failed = (tag, src) => new Promise((resolve) => {
						const element = Object.assign(document.createElement(tag), { onerror: resolve, src });
						document.body.append(element);
					});
					Promise.all([
						failed("img", "/cover.png"),
						failed("video", "/concert.mp4"),
						document.fonts.load("1em Miku").catch(() => {}),
					]).then(() => show("The words of the song."));
				</script>`),
	});
	expect(text).toContain("The words of the song.");
	expect(requested).toEqual(["/"]);
});

test("a frame may show another site and an error, because it is not the page", async () => {
	const { result, text, requested } = await renderOnce({
		"/": () =>
			html(`<script>
					${SHOW}
					addEventListener("message", ({ data }) => show(data));
				</script><iframe src="/embed"></iframe>`),
		"/embed": () => redirect("https://video.test/player"),
		"https://video.test/player": () =>
			new Response('<script>parent.postMessage("The film is online.", "*")</script>', {
				status: 404,
				headers: { "content-type": "text/html" },
			}),
	});
	expect(requested).toEqual(["/", "/embed", "https://video.test/player"]);
	expect(result).toMatchObject({
		outcome: "success",
		statusCode: 200,
		effectiveUrl: `${SITE}/`,
		redirectUrl: null,
	});
	expect(text).toBe("The film is online.");
});

test("each document that a page shows gets a hundred requests, its redirects included", async () => {
	const scripts = (name: string, count: number) =>
		Array.from(
			{ length: count },
			(_, index) => `<script defer src="https://${name}${index}.test/"></script>`,
		).join("");
	const hops = Array.from({ length: 30 }, (_, index) => [
		`https://hop${index}.test/`,
		() => redirect(`https://land${index}.test/`),
	]);
	const { text, requested } = await renderOnce({
		"/": () =>
			html(`${scripts("hop", 30)}${scripts("direct", 60)}<script>
				addEventListener("load", async () => {
					location.href = "/setup.zip";
					// By then the download was refused, so the page has not become another document.
					await new Promise((resolve) => setTimeout(resolve, 500));
					await fetch("https://over.test/").catch(() => {});
					location.href = "/next";
				});
			</script>`),
		...Object.fromEntries(hops),
		"/setup.zip": () => new Response("PK", { headers: { "content-type": "application/zip" } }),
		"/next": () => html(`<script>${SHOW}</script><script src="https://next.test/"></script>`),
		"https://next.test/": () =>
			new Response('show("The next document.")', {
				headers: { "content-type": "text/javascript" },
			}),
	});
	expect(text).toBe("The next document.");
	expect(requested).toHaveLength(103);
	expect(requested.slice(100)).toEqual(["/setup.zip", "/next", "https://next.test/"]);
});

test("a page finds no way to the network that requests don't take", async () => {
	const { text } = await renderOnce({
		"/": () =>
			html(`<iframe></iframe><script>
				${SHOW}
				const names = ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"];
				for (const name of names) {
					try { delete window[name]; } catch {}
				}
				show([window, frames[0]].flatMap((realm) => names.map((name) => typeof realm[name])).join(" "));
			</script>`),
	});
	expect(text).toBe(Array(6).fill("undefined").join(" "));
});
