# ChatBot

[![CI](https://github.com/GreenTeodoro839/ChatBot/actions/workflows/ci.yml/badge.svg)](https://github.com/GreenTeodoro839/ChatBot/actions/workflows/ci.yml)

English | [简体中文](README.zh-CN.md)

A self-hosted chat site for several model providers. The interface comes from DeepSeek's open-source [chat-demo](https://github.com/deepseek-ai/chat-demo); the backend is new: chat users with a password each, conversations stored on the server, web search, a Docker sandbox per conversation where the model runs code to work with files, and a web admin panel.

> This site is meant for people you trust: the sandbox has network access by default, and nothing defends against prompt injection. Read the [security notes](#security-notes) before exposing it.

## Features

- **Several model providers.** They are connected by API protocol (Anthropic Messages, OpenAI Chat Completions and Responses, Google Gemini, among others), and API keys stay on the server.
- **Streaming replies**, with several levels of deep thinking and a stop button.
- **Web search and page reading**, using chat-demo's search steps, sources panel and citation markers. Search and page reading each have two backends to choose from.
- **Working with files.** When code has to run (calculating, plotting, handling PDF or Office files, and the like), the model runs commands in a Docker sandbox that belongs to that conversation and processes the uploaded file with Python or Node. Commands and their output are shown in the reply; files it produces can be downloaded, and images it generates are displayed. Small text attachments are read into the context directly, without a sandbox.
- **Conversations live on the server.** Log in from another device and continue where you left off. Close the browser and the reply in progress still finishes. Each conversation has its own address, `/s/<session id>`.
- **Several people, separate data.** Add chat users in `/admin` → Security, one password each; the password entered at login decides who you are, and conversations, attachments, memory and sandboxes are kept per user. With no users added, the site needs no login and everyone shares the anonymous data.
- **Manual memory.** Write a few facts about yourself in Settings; every conversation gets them.
- **Conversation management.** Edit a question, regenerate, switch between message branches, rename and delete conversations, import and export history.
- **Admin panel.** `/admin` has its own password and configures providers and models, chat users, search, automatic titles and memory, limits and the sandbox. Changes apply without a restart.
- **Interface.** Simplified Chinese and English, light and dark themes, mobile layouts, Markdown, syntax highlighting, KaTeX and Mermaid diagrams.

## How it works

```text
Browser (chat-demo's frontend)
  │ same-origin /api/*: login, sessions, user operations, uploads, SSE streams
  ▼
Backend (Node.js 26 running TypeScript natively, no bundling)
  ├ Models     several providers, streaming
  ├ Tool loop  call the model → run tools → pass results back → until it answers;
  │            one turn runs entirely in the backend
  ├ Web        web_search / web_fetch
  ├ Sandbox    one Docker container per conversation: bash, list_dir, read_file, write_file
  ├ Memory     the entries written in Settings, added to the system prompt of every request
  ├ Admin      /admin: providers, keys, chat users, search and sandbox settings; saves the config and reloads it in place
  └ Storage    SQLite for conversations (one database per user), the file system for attachments
```

Full API keys are used inside the backend process only. The admin panel sees masked previews, and keys are never sent to the browser in full or put into the sandbox.

## Requirements

- [Docker](https://docs.docker.com/engine/install/), for the sandbox and the app image. The Docker deployment also needs the Compose plugin. Verified on Docker Engine 29.9; other container runtimes were not tried.
- [Node.js](https://nodejs.org/) 26 and [pnpm](https://pnpm.io/) when running from source.

## Getting started

### A. Docker Compose

```sh
git clone https://github.com/GreenTeodoro839/ChatBot.git
cd ChatBot/deploy
cp .env.example .env     # optional: set ADMIN_PASSWORD, HOST_DATA_DIR, PORT, PUID, PGID
docker compose up -d
```

Open <http://127.0.0.1:8790/admin>. If neither `ADMIN_PASSWORD` nor `ADMIN_PASSWORD_FILE` is set, the first visit asks you to create the admin password. Add at least one model provider and its key. If the site needs a login, add chat users under Security; saving applies the configuration immediately. Then open <http://127.0.0.1:8790>. No YAML editing is needed on this route.

- The Compose file uses `ghcr.io/greenteodoro839/chatbot:latest` and restarts the container unless stopped.
- Data lives in `/data` inside the container. Compose maps it from `HOST_DATA_DIR`, which defaults to `$PWD/data` under `deploy/`; set it to an absolute host path if you want the data elsewhere.
- The app image sets `CHATBOT_SANDBOX_IMAGE` to `ghcr.io/greenteodoro839/chatbot-sandbox:latest`. The Overview page in `/admin` has a button to pull it.
- Sandbox containers are created on the host through `/var/run/docker.sock`, which Compose mounts. `PUID` and `PGID` (1000 by default) own the data directory and run commands in the sandbox.
- To build the app image from local code, uncomment `build: ..` in `deploy/docker-compose.yml`.

### B. From source

```sh
git clone https://github.com/GreenTeodoro839/ChatBot.git
cd ChatBot
pnpm install
pnpm build

pnpm sandbox:pull     # fetch the sandbox image, see "Sandbox"
pnpm start
```

Open <http://127.0.0.1:8790/admin> and configure the site there; the file is saved to `server/data/config.yaml` by default. To configure through YAML instead, copy `server/config.example.yaml` to `server/config.local.yaml`, add a model provider with its key, then start again. The backend uses that file when it exists. Chat users are not part of the YAML: add them in `/admin` → Security, and the frontend asks for a password only when at least one user exists.

## Configuration

Startup settings are separate from the rest of the configuration. The environment decides where the backend listens and where its files live; providers, search, sandbox and the other sections are YAML, which `/admin` edits for you. The startup layer is:

| Variable                                | Default                  | Purpose                                                                                                |
| --------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------ |
| `CHATBOT_LISTEN`                        | `127.0.0.1:8790`         | Address and port to listen on; overrides `listen` in the YAML                                          |
| `CHATBOT_DATA_DIR`                      | `server/data`            | Runtime data directory; overrides `dataDir`                                                            |
| `CHATBOT_STATIC_DIR`                    | the repository's `dist/` | Built frontends; an empty value serves no frontend; overrides `staticDir`                              |
| `CHATBOT_SANDBOX_IMAGE`                 | `chatbot-sandbox:local`  | Sandbox image used only when the YAML leaves out `sandbox.image`                                       |
| `CHATBOT_HOST_DATA_DIR`                 | none                     | Absolute path of the data directory as seen on the host; needed for the sandbox when running in Docker |
| `ADMIN_PASSWORD`, `ADMIN_PASSWORD_FILE` | none                     | Admin panel password; not part of the YAML; `ADMIN_PASSWORD` wins                                      |

- `CHATBOT_LISTEN`, `CHATBOT_DATA_DIR` and `CHATBOT_STATIC_DIR` override the same keys in the YAML. `CHATBOT_SANDBOX_IMAGE` is only a default for `sandbox.image`; a value written in the YAML wins.
- `CHATBOT_HOST_DATA_DIR` is not a YAML option. When the backend runs in a container, it asks the host's Docker daemon to mount the workspace, so the bind-mount source must be a host path, not the container's `/data`.
- `--config <path>` or `CHATBOT_CONFIG` selects an explicit file; it must exist. In that mode the other startup overrides are not applied (only `CHATBOT_HOST_DATA_DIR` is still read).
- Otherwise the backend reads `server/config.local.yaml` when it exists and `CHATBOT_DATA_DIR` is unset; if not, it reads `<dataDir>/config.yaml`. If neither exists, it starts with empty defaults and `/admin` writes `<dataDir>/config.yaml` on the first save.
- Relative paths in the YAML are resolved against the file's own directory.
- `pnpm config:check` validates the startup configuration and prints a summary, including the number of chat users, without printing keys, passwords or hashes; it exits 0 when valid and 1 on a configuration error.

The Docker app image sets `CHATBOT_LISTEN`, `CHATBOT_DATA_DIR` and `CHATBOT_STATIC_DIR` to its container paths, and `CHATBOT_SANDBOX_IMAGE` to the published sandbox image; the defaults above are for a source install.

Every option is described in [`server/config.example.yaml`](server/config.example.yaml) (in Chinese). The YAML sections:

| Section     | Contents                                                                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `listen`    | Address and port to listen on                                                                                                                                                                                       |
| `dataDir`   | Runtime data directory, see [Data and backups](#data-and-backups)                                                                                                                                                   |
| `staticDir` | Directory with the built frontends. Without it the backend serves no frontend; the template uses `dist/`                                                                                                            |
| `providers` | Model providers: API protocol, base URL, key and the list of models                                                                                                                                                 |
| `search`    | The web search backend and its key. Without it there is no web access                                                                                                                                               |
| `fetch`     | The page reading backend. Left out, it uses DeepSeek's API with the key of `search`; if `search` does not use a DeepSeek key, give `fetch` its own                                                                  |
| `sandbox`   | The sandbox image and its resource limits, see "Sandbox"                                                                                                                                                            |
| `limits`    | Output limit per reply, model calls per turn (32 by default), and how long the upstream may stay silent (10 min)                                                                                                    |
| `memory`    | Automatic memory distillation: the model and schedule. Left out, automatic distillation is off; manual memory and local history search remain                                                                       |
| `title`     | Model used for automatic conversation titles. Left out, the title is the first line of the first question; otherwise it is generated once after the first turn, with the temporary title kept on failure or timeout |

Chat users are not in the YAML: add them in `/admin` → Security. An `auth` section left in an old configuration file stops the backend at startup with an error that names it.

A few rules:

- **Keys**: one of `apiKey` (the key itself, written in the config), `apiKeyFile` or `apiKeyEnv`. Only one of the three may be written; the backend refuses to start otherwise. With `apiKey` the config file holds the key, so keep that file private. `server/config.local.yaml` is already ignored by git.
- **Provider and model names.** The frontend identifies models by name, so provider names must be unique and model names must be unique within a provider. The backend exits with an error otherwise.
- **`compat`**. For a model reached through a gateway or a LAN proxy, pi-ai may guess its compatibility wrong: thinking cannot be turned off, or requests carry fields the gateway rejects. A provider and each model can carry a `compat` block that is passed to pi-ai as is to correct this.

## Admin panel (`/admin`)

The admin panel has its own password, separate from the chat login. Set it with `ADMIN_PASSWORD` or `ADMIN_PASSWORD_FILE`; the Docker template passes `ADMIN_PASSWORD` from `.env`. If neither is set, the first visit asks for a password of at least 6 characters and saves a scrypt hash to `<dataDir>/admin.json` (mode 0600). The panel uses a `chatbot_admin` cookie scoped to `/admin`; a chat login cannot open it, and an admin login cannot call the chat API.

From the panel:

- **Providers and models.** Start from a preset (DeepSeek through its Anthropic or OpenAI-compatible API, Anthropic, OpenAI, Google Gemini, OpenRouter, or a custom provider), add models from pi-ai's built-in catalog, discover models from the upstream `/models` endpoint, and test a model with a small request.
- **Chat users.** Under Security, add a user with a name and a password; at login the password decides who the user is. The list shows each user's id. Changing a password or deleting a user invalidates that user's sessions; deleting also removes all of that user's data. With no users, the chat needs no login.
- **Web access.** Configure the search and page-reading backends and their keys.
- **Automatic titles and memory.** Pick the model for each from the configured providers and adjust the memory schedule.
- **Limits and sandbox.** Set the output, step and idle limits, the sandbox image and resource caps, and pull the image from the Overview page.

Saving validates the whole configuration first, writes the YAML file (mode 0600) and swaps the running configuration in place. New requests use it immediately; a reply already streaming finishes on the configuration it started with. Sandbox settings apply to containers created afterwards; an existing container keeps the limits it was created with until it is recreated. No restart is needed.

Secrets stay masked in the panel: a long inline key shows only its first and last four characters, a short one is all dots, and `apiKeyFile` / `apiKeyEnv` show the file or variable name, never the value. Saving unrelated settings keeps those entries as they are.

## Deployment

For a long-running install, the Docker Compose file from the quick start is the simplest option. [`deploy/docker-compose.yml`](deploy/docker-compose.yml) uses the published app image, restarts unless stopped, publishes `PORT` (8790 by default), and mounts both the data directory and the host's Docker socket.

- Set `HOST_DATA_DIR` to an absolute path on the host. It is the bind-mount source for sandbox workspaces, so the container's `/data` cannot stand in for it. The default is `$PWD/data` in the directory where you run Compose.
- `PUID` and `PGID` (1000 by default) own the data directory and run commands in the sandbox. The entrypoint changes the owner of the data directory only, then adds the Docker socket's group before dropping privileges.
- To build the app image yourself, uncomment `build: ..` in the Compose file. CI publishes `linux/amd64` and `linux/arm64` images to `ghcr.io/greenteodoro839/chatbot`.

Without Docker for the app itself, hand the process to systemd. The repository has a unit file, [`deploy/chatbot.service`](deploy/chatbot.service). Adjust the user, the directory and the path to `node` as described in its comments; it also shows how to pass the startup variables through an `EnvironmentFile`. Then:

```sh
sudo cp deploy/chatbot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now chatbot
journalctl -u chatbot -f
```

Before that, make sure `pnpm install` and `pnpm build` have been run, the sandbox image has been pulled, and `dataDir` is writable by the user the service runs as. On a server, point `dataDir` to a directory outside the repository (for example `/var/lib/chatbot`) so that updating the code never mixes with the data. The backend still needs access to Docker for the sandbox.

### Reverse proxy and HTTPS

The login state travels in a cookie, so put the site behind HTTPS when it is reachable from outside. With Caddy, [`deploy/Caddyfile.example`](deploy/Caddyfile.example) is ready to adapt:

```caddyfile
chat.example.com {
    encode zstd gzip
    request_body {
        max_size 64MB
    }
    reverse_proxy 127.0.0.1:8790 {
        flush_interval -1
    }
}
```

Caddy obtains and renews the certificate itself, sends `Host` and `X-Forwarded-Proto`, and `flush_interval -1` turns off buffering so replies stream through.

With nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:8790;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;

    # Replies stream: turn buffering off and raise the read timeout,
    # or the stream is held back or cut
    proxy_buffering off;
    proxy_read_timeout 600s;

    # Uploads travel in the request body; the backend's limit is 64 MB
    client_max_body_size 64m;
}
```

- Pass `Host` unchanged, including the port (hence `$http_host`). The backend checks the `Origin` of write operations against it and answers 403 on a mismatch.
- With `X-Forwarded-Proto: https` the login cookies get the `Secure` flag.
- Login throttling counts failures per client address (10 in 10 minutes), for both the chat and the admin panel. Behind a reverse proxy every login comes from the proxy's address, so the count is shared by the whole site.

## Sandbox

The first time the model needs to run code, the backend starts a container for that conversation. It holds Python 3.13 (numpy, pandas, matplotlib, openpyxl, pypdf, python-docx, python-pptx, pillow and more), Node 22, common command-line tools (curl, git, jq, poppler, ImageMagick and others) and Chinese fonts. Uploaded attachments are read-only in `uploads/`, and the model is told to put its output in `output/`; every file written or changed during the turn is listed under the reply and can be downloaded. After 30 idle minutes the container is stopped but not deleted, and started again on next use, so packages installed with `pip install` are still there.

The Dockerfile is in [`sandbox/`](sandbox/Dockerfile). On every push to `main`, once CI's checks pass, CI builds the sandbox image from it and the app image from the root `Dockerfile`, then publishes both to ghcr (`linux/amd64` and `linux/arm64`). Pushing a `v*` git tag publishes too. No prebuilt image is committed to the repository.

The Docker app image sets `CHATBOT_SANDBOX_IMAGE` to `ghcr.io/greenteodoro839/chatbot-sandbox:latest`, and the Overview page in `/admin` can pull it. A local source install still defaults to `chatbot-sandbox:local`; use `pnpm sandbox:pull` or `pnpm sandbox:build`.

```sh
pnpm sandbox:pull      # pull :latest from ghcr and tag it as chatbot-sandbox:local, the name a source install uses
pnpm sandbox:build     # build it yourself, for when you change the Dockerfile or tools.py
```

- **Image name and version.** A source install uses `chatbot-sandbox:local` by default. To use another name or a fixed version, set `sandbox.image` in the config or in `/admin`, for example `ghcr.io/greenteodoro839/chatbot-sandbox:sha-1a2b3c4`. Tags are `latest`, which follows `main`; `sha-<seven characters>` for every commit that was published; and, when a `v*` git tag is pushed, a tag of the same name. Pull again after updating the code.
- **Mirrors.** When you build yourself, the build arguments `BASE_IMAGE`, `NODE_IMAGE` and `PIP_INDEX_URL` switch to mirrors:

  ```sh
  docker build -t chatbot-sandbox:local \
    --build-arg BASE_IMAGE=<a python:3.13-slim image> \
    --build-arg NODE_IMAGE=<a node:22-slim image> \
    --build-arg PIP_INDEX_URL=<a pip index> sandbox
  ```

- **Resource limits.** Memory and CPU are unlimited by default, with at most 1024 processes. To tighten this, set `sandbox.memoryMb`, `sandbox.cpus` and `sandbox.pidsLimit`.
- **Changing the image.** `sandbox/tools.py` is the tool the backend uses to read and write the workspace; its subcommands and exit codes are a contract between the backend and the image, so changing it means changing the backend too. Add any other packages and tools freely, then run `pnpm sandbox:build`.
- **Existing containers are not updated.** A container is created only when it does not exist, so after a new image or new resource limits it keeps what it was created with until its conversation is deleted. To apply a change right away, remove the container (named `chatbot-sb-<user id>-<session id>`, or `chatbot-sb-default-<session id>` when no users are configured); the backend recreates it from the current image on next use, and the files in the workspace stay.

## Data and backups

```
<data directory>/
  config.yaml            configuration written by /admin when this is the startup file
  admin.json             the admin password hash (scrypt), mode 0600
  users.json             chat users: names and scrypt password hashes, mode 0600
  users/<user id>/
    chat.db              conversations (SQLite)
    files/<file id>/     original attachments
    workspaces/<session>/  sandbox workspace: files/ is writable by the sandbox,
                           uploads/ holds the attachments and is read-only
    memory/memory.json   memory
```

Chat users are added in `/admin` → Security, and the password entered at login decides which `users/<user id>/` is used. With no users configured the site needs no login and everything lives in `users/default/`. When the backend reads `server/config.local.yaml` or a file given with `--config` / `CHATBOT_CONFIG`, `/admin` writes back to that file instead; `admin.json` and `users.json` always stay in the data directory.

The conversation database runs in SQLite's WAL mode, so recent writes may still sit in the `-wal` file next to it, and copying `chat.db` while the backend runs can give you an incomplete copy. There are two ways to back up:

- **Stop the service** and copy the whole data directory. This is the complete backup. If the config file is outside the data directory, copy it too.
- **Keep it running** and export a consistent `chat.db` with `VACUUM INTO`, then copy `files/`, `memory/` and `workspaces/` as plain files. If someone uploads or deletes an attachment while you copy, that copy may not line up. Run the export once per user:

  ```sh
  sqlite3 <data directory>/users/<user id>/chat.db "VACUUM INTO '/path/to/backup/chat.db'"
  ```

## Security notes

- **Only for people you trust.** Chat users log in with a password, and each user's conversations, attachments, memory and sandboxes are separate; anyone who knows a user's password is that user. The admin panel has a separate password.
- **Guard `/admin`.** It can change providers, keys, chat users and the sandbox. Set an admin password (`ADMIN_PASSWORD` or `ADMIN_PASSWORD_FILE`) before exposing the site; otherwise the first visitor chooses it.
- **The sandbox has network access by default.** `pip install` and `curl` work out of the box, and it can reach your LAN. There is no switch for this; add a Docker network rule if you need isolation.
- **No defense against prompt injection.** Page content can talk the model into running a command it should not. This is a known and accepted risk; the container is the only isolation.
- **Run the backend as a regular user.** Commands in the sandbox run with the backend's uid, so running it as root gives up that layer.
- **Keys never leave the backend in full.** The admin panel receives only masked previews. Full keys are not sent to the browser, not written to logs, and not put into the sandbox or its environment.

## Development

| Command              | Purpose                                                                  |
| -------------------- | ------------------------------------------------------------------------ |
| `pnpm dev`           | Chat frontend (8090), admin panel (8091) and backend (8790), with reload |
| `pnpm build`         | Build both frontends into `dist/`                                        |
| `pnpm build:chat`    | Build the chat frontend only                                             |
| `pnpm build:admin`   | Build the admin panel into `dist/admin/`                                 |
| `pnpm start`         | Start the backend; it serves the built frontends and the APIs            |
| `pnpm config:check`  | Validate the startup configuration and print a summary                   |
| `pnpm type`          | TypeScript type checks                                                   |
| `pnpm lint`          | oxlint                                                                   |
| `pnpm format`        | Format with oxfmt                                                        |
| `pnpm test`          | Backend unit and integration tests (`node --test`)                       |
| `pnpm docker:build`  | Build the app image as `chatbot:local`                                   |
| `pnpm sandbox:pull`  | Pull the sandbox image published by CI                                   |
| `pnpm sandbox:build` | Build the sandbox image locally                                          |

In `pnpm test`, the unit tests of `tools.py` need `python3` on `PATH`; the sandbox integration tests use real Docker and need `docker` to work for your user and the `chatbot-sandbox:local` image to exist. Each group is skipped when what it needs is missing. CI runs the type checks, lint, conformance check, build and all tests on pushes to `main`, on `v*` tag pushes and on pull requests ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

```text
src/        chat frontend (React 18, zustand, rspack), adapted from chat-demo
admin/      admin panel frontend (React 18, rspack), built into dist/admin
shared/     protocol types and pure functions shared by both sides
server/     backend, including the admin API in server/src/admin/
sandbox/    the sandbox image's Dockerfile and tools.py
deploy/     Docker Compose, Caddy and systemd templates
doc/        design documents (in Chinese), start at doc/README.md
```

## License

[MIT](LICENSE). This project is built on [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo) (MIT) and keeps its interface and most of its frontend code. Parts of the web search, page reading and sandbox tools are taken from [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (MIT).
