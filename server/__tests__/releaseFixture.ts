import path from "node:path";
import { createDatabaseFile, createStorageFixture } from "./storageFixture.js";

/**
 * A private copy of a database that an earlier release wrote, kept in `fixtures`. A release that
 * was killed also left a log, which holds what is not part of the database file yet.
 */
export async function copyReleaseDatabase(name: string, log?: string) {
	const read = async (fixture: string) =>
		Bun.gunzipSync(await Bun.file(path.join(import.meta.dir, "fixtures", fixture)).bytes());
	using cleanup = new DisposableStack();
	const file = cleanup.use(createDatabaseFile());
	await Bun.write(file.path, await read(name));
	if (log) await Bun.write(`${file.path}-wal`, await read(log));
	cleanup.move();
	return file;
}

/** Opens a private copy of a database that an earlier release wrote. */
export async function openReleaseDatabase(...names: Parameters<typeof copyReleaseDatabase>) {
	using cleanup = new DisposableStack();
	const file = cleanup.use(await copyReleaseDatabase(...names));
	const storage = cleanup.use(createStorageFixture(file.path));
	const owned = cleanup.move();
	return Object.assign(storage, { [Symbol.dispose]: () => owned.dispose() });
}
