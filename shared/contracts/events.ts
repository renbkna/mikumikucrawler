import type { Static } from "typebox";
import { isOneOf } from "../isOneOf.js";
import { CrawlEventEnvelopeSchema } from "./schemas.js";

export type CrawlEventEnvelope = Static<typeof CrawlEventEnvelopeSchema>;
export type CrawlEventType = CrawlEventEnvelope["type"];
export const CrawlEventTypeValues = CrawlEventEnvelopeSchema.anyOf.map(
	(event) => event.properties.type.const,
);

const SETTLED_CRAWL_EVENT_TYPE_VALUES = [
	"crawl.completed",
	"crawl.failed",
	"crawl.stopped",
	"crawl.paused",
] as const satisfies readonly CrawlEventType[];
export type SettledCrawlEventType = (typeof SETTLED_CRAWL_EVENT_TYPE_VALUES)[number];

export type CrawlEventMap = {
	[TType in CrawlEventType]: Extract<CrawlEventEnvelope, { type: TType }>["payload"];
};

export type CrawlLogLevel = CrawlEventMap["crawl.log"]["level"];

export type CrawlEventEnvelopeBase<TType extends CrawlEventType> = Omit<
	CrawlEventEnvelope,
	"type" | "payload"
> & {
	type: TType;
	payload: CrawlEventMap[TType];
};

export function isSettledCrawlEventType(value: CrawlEventType): value is SettledCrawlEventType {
	return isOneOf(SETTLED_CRAWL_EVENT_TYPE_VALUES, value);
}
