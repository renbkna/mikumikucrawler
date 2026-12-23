import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStorage } from "../storage/db.js";

/** Opens a private copy of a database that an earlier release wrote, kept in `fixtures`. */
export async function openReleaseDatabase(name: string) {
	const directory = mkdtempDisposableSync(path.join(tmpdir(), "miku-release-"));
	const file = path.join(directory.path, "crawler.db");
	const saved = Bun.file(path.join(import.meta.dir, "fixtures", name));
	await Bun.write(file, Bun.gunzipSync(await saved.bytes()));
	const storage = createStorage(file);
	return {
		...storage,
		[Symbol.dispose]() {
			storage.close();
			directory[Symbol.dispose]();
		},
	};
}
