import path from "node:path";
import { createDatabaseFile, createStorageFixture } from "./storageFixture.js";

/** Opens a private copy of a database that an earlier release wrote, kept in `fixtures`. */
export async function openReleaseDatabase(name: string) {
	using cleanup = new DisposableStack();
	const file = cleanup.use(createDatabaseFile());
	const saved = Bun.file(path.join(import.meta.dir, "fixtures", name));
	await Bun.write(file.path, Bun.gunzipSync(await saved.bytes()));
	const storage = cleanup.use(createStorageFixture(file.path));
	const owned = cleanup.move();
	return Object.assign(storage, { [Symbol.dispose]: () => owned.dispose() });
}
