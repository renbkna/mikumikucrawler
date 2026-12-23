/** The last moment that a Date can represent. Later deadlines cannot be kept. */
export const LATEST_RETRY_AT = 8_640_000_000_000_000;

// RFC 9110 §5.6.7 requires both obsolete HTTP date forms as well as IMF-fixdate.
// Normalize them to the UTC wire format before asking Date to validate the calendar.
function httpDate(value: string, now: number): string {
	const asctime = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ( [1-9]|[0-9]{2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/;
	const rfc850 =
		/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/;
	if (!value.includes(","))
		return value.replace(
			asctime,
			(_, day: string, month: string, date: string, time: string, year: string) =>
				`${day}, ${date.replace(" ", "0")} ${month} ${year} ${time} GMT`,
		);
	return value.replace(
		rfc850,
		(_, day: string, date: string, month: string, year: string, time: string) => {
			const cutoff = new Date(now);
			const lastYear = cutoff.getUTCFullYear() + 50;
			const cutoffMonth = cutoff.getUTCMonth();
			cutoff.setUTCFullYear(lastYear);
			// Feb 29 has no counterpart 50 years later. March is already past the cutoff.
			if (cutoff.getUTCMonth() !== cutoffMonth) cutoff.setUTCHours(0, 0, 0, -1);
			const candidate = lastYear - ((lastYear - Number(year)) % 100);
			const format = (fullYear: number) =>
				`${day.slice(0, 3)}, ${date} ${month} ${fullYear} ${time} GMT`;
			const stamp = format(candidate);
			return Date.parse(stamp) > cutoff.getTime() ? format(candidate - 100) : stamp;
		},
	);
}

/** Milliseconds from now, or undefined when the field is missing or invalid. */
export function parseRetryAfter(value: string | null): number | undefined {
	const field = value?.trim();
	if (!field) return undefined;
	if (/^\d+$/.test(field)) return Number(field) * 1000;
	const now = Date.now();
	const stamp = httpDate(field, now);
	const date = new Date(stamp);
	// Date.parse also accepts decimal numbers, ISO dates and overflowing calendar days.
	if (!Number.isFinite(date.getTime()) || date.toUTCString() !== stamp) return undefined;
	return Math.max(date.getTime() - now, 0);
}
