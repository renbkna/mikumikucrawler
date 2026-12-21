const STORAGE_DATE_TIME_PATTERN =
	/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})?$/;

/** SQLite's zone-less timestamps are UTC. Validate the calendar before applying any offset. */
export function canonicalizeStorageDateTime(value: string): string | null {
	const match = STORAGE_DATE_TIME_PATTERN.exec(value.trim());
	if (!match) return null;
	const [, day, clock, fraction = "", zone = "Z"] = match;
	// A UTC round trip catches normalized dates such as February 30 and 24:00.
	// Parsing the four-digit year directly also avoids Date.UTC's 1900 offset for years 00–99.
	const local = `${day}T${clock}`;
	const calendar = new Date(`${local}Z`);
	if (!Number.isFinite(calendar.getTime())) return null;
	const canonical = calendar.toISOString();
	if (canonical.slice(0, 19) !== local) return null;
	if (!fraction && zone === "Z") return canonical;
	const timestamp = Date.parse(`${local}${fraction}${zone}`);
	return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}
