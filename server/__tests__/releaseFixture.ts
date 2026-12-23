import path from "node:path";
import { createDatabaseFile, createStorageFixture } from "./storageFixture.js";

/** A private copy of a database that an earlier release wrote, kept in `fixtures`. */
export async function copyReleaseDatabase(name: string) {
	const saved = Bun.file(path.join(import.meta.dir, "fixtures", name));
	const bytes = Bun.gunzipSync(await saved.bytes());
	using cleanup = new DisposableStack();
	const file = cleanup.use(createDatabaseFile());
	await Bun.write(file.path, bytes);
	cleanup.move();
	return file;
}

/** Opens a private copy of a database that an earlier release wrote. */
export async function openReleaseDatabase(name: string) {
	using cleanup = new DisposableStack();
	const file = cleanup.use(await copyReleaseDatabase(name));
	const storage = cleanup.use(createStorageFixture(file.path));
	const owned = cleanup.move();
	return Object.assign(storage, { [Symbol.dispose]: () => owned.dispose() });
}
