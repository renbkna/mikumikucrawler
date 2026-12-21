# deployment

run these commands from the repository root. use one server process per SQLite file.
read the [storage requirements](configuration.md#storage) before reusing a database.
a schema mismatch stops startup. use a new file or Docker volume to start fresh.

## Bun

follow the [quick start](../README.md#quick-start) through Chromium installation.
set `VITE_BACKEND_URL` before building if the API runs on a separate origin.
leave it unset for same-origin deployments.

```bash
bun run build
NODE_ENV=production \
FRONTEND_URL=https://crawler.example.com \
DB_PATH=./data/crawler.db \
bun start
```

set `FRONTEND_URL` to the browser-visible production origin. development binds
to `127.0.0.1` and permits localhost targets. production binds to `0.0.0.0`
and denies localhost targets.

## Docker

```bash
docker build -t mikumikucrawler .
docker run --rm --init --ipc=host \
  --security-opt seccomp=docker/seccomp_profile.json \
  -p 3000:3000 \
  -v mikumikucrawler-data:/app/data \
  -e FRONTEND_URL=http://localhost:3000 \
  mikumikucrawler
```

the named volume keeps SQLite data across container replacements. the image
runs as `pwuser` with Chromium's sandbox enabled. use the checked-in
[seccomp profile](../docker/seccomp_profile.json) with SHA-256
`dfea086789bff2999aab1f950ffa6e50cf3d38492a3c7476aee637780e42c75b`.

for a separate API, pass `--build-arg VITE_BACKEND_URL=https://api.example.com`
to `docker build`.
