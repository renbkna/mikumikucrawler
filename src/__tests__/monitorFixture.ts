import type { Page } from "playwright";
import { withBrowserProbe } from "./browserFixture.js";
import { compiledAppStyles } from "./compiledAppStyles.js";

/**
 * The real App under StrictMode with a server that the test plays: `addPage` saves a page or an
 * issue of the shown crawl, and `settle` ends it. After `hold` commands wait for `answer`. A
 * `server.refuse` is the error that every command gets.
 */
const entry = `
import {StrictMode, createElement} from "react";
import {createRoot} from "react-dom/client";
import App from ${JSON.stringify(new URL("../App.tsx", import.meta.url).pathname)};
window.Audio=class {async play(){} pause(){} removeAttribute(){} load(){}};
window.server={crawl:null,pages:[],results:[],saved:[],stream:null,held:null,refuse:null,commands:[],reads:[]};
window.hold=()=>{server.commands=[];server.held=new Promise(resolve=>window.answer=resolve)};
const counters=()=>({pagesScanned:server.results.length,successCount:server.pages.length,
	failureCount:server.results.length-server.pages.length,skippedCount:0,linksFound:0,mediaFiles:0,totalDataKb:0});
window.snapshot=()=>({crawl:{...server.crawl,counters:counters()},pages:server.pages.toReversed(),
	results:[...server.results],pageCount:server.pages.length});
window.emit=(type,payload)=>server.stream?.onEvent({crawlId:server.crawl.id,sequence:++server.crawl.eventSequence,
	type,payload,timestamp:new Date().toISOString()});
window.addPage=(path,reason=null)=>{
	const home="https://example.com/";
	const url=home+path;
	const result={url,parentUrl:path?home:null,depth:path?1:0,outcome:reason?"failure":"success",statusCode:200,
		redirectUrl:null,responseMs:12,effectiveUrl:url,reason,retries:0,linksFound:0};
	server.results.push(result);
	if(!reason){
		const page={id:server.pages.length+1,url,title:"Page /"+path,description:"",domain:"example.com",
			contentType:"text/html",details:{}};
		server.pages.push(page);
		emit("crawl.page",{...page,pageCount:server.pages.length});
	}
	emit("crawl.progress",{counters:counters(),queue:{activeRequests:1,queueLength:3,elapsedTime:2,pagesPerSecond:1},
		stopReason:null,result});
};
window.settle=status=>{
	server.crawl.status=status;
	emit("crawl."+status,{counters:counters(),stopReason:null});
};
createRoot(document.getElementById("root")).render(createElement(StrictMode,null,createElement(App)));
`;

const api = `
async function command(name,answer){
	server.commands.push(name);
	await server.held;
	return server.refuse?{ok:false,status:503,error:server.refuse}:{ok:true,data:answer()};
}
export async function listResumableCrawls(){
	return server.refuse?{ok:false,status:503,error:server.refuse}:{ok:true,data:[...server.saved]};
}
export const createCrawl=(id,options)=>command("create",()=>{
	server.pages=[];server.results=[];
	server.crawl={id,target:options.target,options,status:"starting",stopReason:null,eventSequence:1};
	return snapshot().crawl;
});
export const resumeCrawl=()=>command("resume",()=>{
	server.saved=[];
	server.crawl={...server.crawl,status:"starting",eventSequence:server.crawl.eventSequence+1};
	return snapshot();
});
export const stopCrawl=(id,mode)=>command(mode,()=>{
	server.crawl={...server.crawl,status:mode==="pause"?"paused":"stopped",eventSequence:server.crawl.eventSequence+1};
	if(mode==="pause")server.saved=[{...snapshot().crawl,updatedAt:new Date().toISOString()}];
	return snapshot();
});
export const deleteCrawl=()=>command("delete",()=>{server.saved=server.saved.slice(1);return null});
export async function downloadCrawlExport(id){
	return server.crawl?.id===id?{ok:true,data:{blob:new Blob(["{}"]),filename:"crawl.json"}}
		:{ok:false,status:404,error:"Crawl not found"};
}
export function subscribeToCrawlEvents(id,handlers){
	server.stream=handlers;
	queueMicrotask(()=>{
		handlers.onOpen();
		server.crawl.status="running";
		emit("crawl.started",{target:server.crawl.target,resume:false,dynamicRendering:true});
	});
	return {close(){if(server.stream===handlers)server.stream=null}};
}
export async function getCrawlRecoverySnapshot(id){
	return server.crawl?.id===id?{ok:true,data:snapshot()}:{ok:false,status:404,error:"Crawl not found"};
}
export async function getPageContent(id,pageId,signal){
	// StrictMode mounts everything twice and gives up the first request before it leaves.
	await null;
	if(signal.aborted)return {ok:false,error:"Aborted"};
	server.reads.push(pageId);
	const list=Array.from({length:30},(_,i)=>'<li><a href="/'+pageId+"/"+i+'">Link '+i+"</a></li>").join("");
	const text=Array.from({length:60},(_,i)=>"<p>Paragraph "+i+"</p>").join("");
	return {ok:true,data:{effectiveUrl:"https://example.com/"+pageId,
		content:"<main><h1>Text of page "+pageId+"</h1>"+text+"<ul>"+list+"</ul></main>"}};
}
export async function searchStoredPages(id,query){return {ok:true,data:{query,count:0,results:[]}}}
`;

export async function withMonitor(run: (page: Page) => Promise<void>): Promise<void> {
	await withBrowserProbe(
		{
			entry,
			resolveDir: new URL("..", import.meta.url).pathname,
			replacements: [{ filter: /\/src\/api\/(crawls|pages|search)\.ts$/, contents: api }],
			ready: "!!document.querySelector('#target-url')",
		},
		async (page) => {
			await page.setViewportSize({ width: 1280, height: 900 });
			await page.emulateMedia({ reducedMotion: "reduce" });
			await page.addStyleTag({ content: compiledAppStyles });
			await run(page);
		},
	);
}

/** Launches a crawl, which has saved its first page once this returns. */
export async function launchCrawl(page: Page) {
	await page.locator("#target-url").fill("https://example.com/");
	await page.getByRole("button", { name: /Quick launch/ }).press("Enter");
	await page.getByText("Running", { exact: true }).waitFor();
	await page.evaluate("addPage('')");
	await page.getByRole("button", { name: "Reader" }).waitFor();
}

/** What a keyboard user is on: the element that has the focus, by its name. */
export const focused = (page: Page) =>
	page.evaluate(() => {
		const element = document.activeElement;
		if (!element || element === document.body) return "nothing";
		const label = element.getAttribute("aria-label") ?? element.getAttribute("title");
		return label ?? element.textContent?.trim().replace(/\s+/g, " ");
	});
