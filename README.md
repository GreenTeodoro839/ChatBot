# ChatBot

[![CI](https://github.com/GreenTeodoro839/ChatBot/actions/workflows/ci.yml/badge.svg)](https://github.com/GreenTeodoro839/ChatBot/actions/workflows/ci.yml)

English | [简体中文](README.zh-CN.md)

A self-hosted chat site for several model providers. The interface comes from DeepSeek's open-source [chat-demo](https://github.com/deepseek-ai/chat-demo); the backend is new: a password to log in, conversations stored on the server, web search, and a Docker sandbox per conversation where the model runs code to work with files.

> This site is meant for people you trust: the sandbox has network access by default, and nothing defends against prompt injection. Read the [security notes](#security-notes) before exposing it.

## Features

- **Several model providers.** They are connected by API protocol (Anthropic Messages, OpenAI Chat Completions and Responses, Google Gemini, among others), and API keys stay on the server.
- **Streaming replies**, with several levels of deep thinking and a stop button.
- **Web search and page reading**, using chat-demo's search steps, sources panel and citation markers. Search and page reading each have two backends to choose from.
- **Working with files.** When code has to run (calculating, plotting, handling PDF or Office files, and the like), the model runs commands in a Docker sandbox that belongs to that conversation and processes the uploaded file with Python or Node. Commands and their output are shown in the reply; files it produces can be downloaded, and images it generates are displayed. Small text attachments are read into the context directly, without a sandbox.
- **Conversations live on the server.** Log in from another device and continue where you left off. Close the browser and the reply in progress still finishes. Each conversation has its own address, `/s/<session id>`.
- **Manual memory.** Write a few facts about yourself in Settings; every conversation gets them.
- **Conversation management.** Edit a question, regenerate, switch between message branches, rename and delete conversations, import and export history.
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
  └ Storage    SQLite for conversations, the file system for attachments
```

API keys are used inside the backend process only. They are never sent to the browser or into the sandbox.

## Requirements

- [Node.js](https://nodejs.org/) 26
- [pnpm](https://pnpm.io/)
- [Docker](https://docs.docker.com/engine/install/), for the sandbox. The user that runs the backend must be able to run `docker`. Verified on Docker Engine 29.9; other container runtimes were not tried. Compose is not needed.

## Getting started

```sh
git clone https://github.com/GreenTeodoro839/ChatBot.git
cd ChatBot
pnpm install
pnpm build

pnpm sandbox:pull     # fetch the sandbox image, see "Sandbox"
cp server/config.example.yaml server/config.local.yaml
```

Edit `server/config.local.yaml`: change the login password and configure at least one model provider with its key. Then:

```sh
pnpm start
```

Open <http://127.0.0.1:8790> and log in with the password from the config.

## Configuration

Configuration is a single YAML file. Every option is described in [`server/config.example.yaml`](server/config.example.yaml) (in Chinese). The backend reads `server/config.local.yaml` by default; `--config <path>` or the `CHATBOT_CONFIG` environment variable selects another file. Relative paths in the file are resolved against the file's own directory.

| Section     | Contents                                                                                                                                           |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `listen`    | Address and port to listen on                                                                                                                      |
| `dataDir`   | Runtime data directory, see [Data and backups](#data-and-backups)                                                                                  |
| `staticDir` | Directory with the built frontend. Without it the backend serves only `/api`; the template uses `dist/`                                            |
| `auth`      | The login password: one of `password`, `passwordFile`, `passwordEnv`. Leave the section out for no login                                           |
| `providers` | Model providers: API protocol, base URL, key and the list of models                                                                                |
| `search`    | The web search backend and its key. Without it there is no web access                                                                              |
| `fetch`     | The page reading backend. Left out, it uses DeepSeek's API with the key of `search`; if `search` does not use a DeepSeek key, give `fetch` its own |
| `sandbox`   | The sandbox image and its resource limits, see "Sandbox"                                                                                           |
| `limits`    | Output limit per reply, model calls per turn (32 by default), and how long the upstream may stay silent (10 min)                                   |
| `title`     | Model used for automatic conversation titles. Left out, the title is the first line of the first question; otherwise it is generated once after the first turn, with the temporary title kept on failure or timeout |

A few rules:

- **Keys**: one of `apiKey` (the key itself, written in the config), `apiKeyFile` or `apiKeyEnv`. Only one of the three may be written; the backend refuses to start otherwise. With `apiKey` the config file holds the key, so keep that file private. `server/config.local.yaml` is already ignored by git.
- **Provider and model names.** The frontend identifies models by name, so provider names must be unique and model names must be unique within a provider. The backend exits with an error otherwise.
- **`compat`**. For a model reached through a gateway or a LAN proxy, pi-ai may guess its compatibility wrong: thinking cannot be turned off, or requests carry fields the gateway rejects. A provider and each model can carry a `compat` block that is passed to pi-ai as is to correct this.

## Deployment

For a long-running install, hand it to systemd. The repository has a unit file, [`deploy/chatbot.service`](deploy/chatbot.service). Adjust the user, the directory and the path to `node` as described in its comments, then:

```sh
sudo cp deploy/chatbot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now chatbot
journalctl -u chatbot -f
```

Before that, make sure `pnpm install` and `pnpm build` have been run, the sandbox image has been pulled, and `dataDir` is writable by the user the service runs as. On a server, point `dataDir` to a directory outside the repository (for example `/var/lib/chatbot`) so that updating the code never mixes with the data.

### Reverse proxy and HTTPS

The login state travels in a cookie, so put the site behind HTTPS when it is reachable from outside. With nginx:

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
- With `X-Forwarded-Proto: https` the login cookie gets the `Secure` flag.
- Login throttling counts failures per client address (10 in 10 minutes). Behind a reverse proxy every login comes from the proxy's address, so the count is shared by the whole site.

## Sandbox

The first time the model needs to run code, the backend starts a container for that conversation. It holds Python 3.13 (numpy, pandas, matplotlib, openpyxl, pypdf, python-docx, python-pptx, pillow and more), Node 22, common command-line tools (curl, git, jq, poppler, ImageMagick and others) and Chinese fonts. Uploaded attachments are read-only in `uploads/`, and the model is told to put its output in `output/`; every file written or changed during the turn is listed under the reply and can be downloaded. After 30 idle minutes the container is stopped but not deleted, and started again on next use, so packages installed with `pip install` are still there.

The Dockerfile is in [`sandbox/`](sandbox/Dockerfile). On every push to `main`, once CI's checks pass, CI builds the image from it and publishes it to `ghcr.io/greenteodoro839/chatbot-sandbox` (`linux/amd64` and `linux/arm64`). Pushing a git tag publishes too. No prebuilt image is committed to the repository.

```sh
pnpm sandbox:pull      # pull :latest from ghcr and tag it as chatbot-sandbox:local, the name the backend uses
pnpm sandbox:build     # build it yourself, for when you change the Dockerfile or tools.py
```

- **Image name and version.** The backend uses `chatbot-sandbox:local` by default. To use another name or a fixed version, set `sandbox.image` in the config, for example `ghcr.io/greenteodoro839/chatbot-sandbox:sha-1a2b3c4`. Tags are `latest`, which follows `main`; `sha-<seven characters>` for every commit that was published; and, when a git tag is pushed, a tag of the same name. Pull again after updating the code.
- **Mirrors.** When you build yourself, the build arguments `BASE_IMAGE`, `NODE_IMAGE` and `PIP_INDEX_URL` switch to mirrors:

  ```sh
  docker build -t chatbot-sandbox:local \
    --build-arg BASE_IMAGE=<a python:3.13-slim image> \
    --build-arg NODE_IMAGE=<a node:22-slim image> \
    --build-arg PIP_INDEX_URL=<a pip index> sandbox
  ```

- **Resource limits.** Memory and CPU are unlimited by default, with at most 1024 processes. To tighten this, set `sandbox.memoryMb`, `sandbox.cpus` and `sandbox.pidsLimit`.
- **Changing the image.** `sandbox/tools.py` is the tool the backend uses to read and write the workspace; its subcommands and exit codes are a contract between the backend and the image, so changing it means changing the backend too. Add any other packages and tools freely, then run `pnpm sandbox:build`.
- **Existing containers are not updated.** A container is created only when it does not exist, so after a new image or new resource limits it keeps what it was created with until its conversation is deleted. To apply a change right away, remove the container (named `chatbot-sb-<session id>`); the backend recreates it from the current image on next use, and the files in the workspace stay.

## Data and backups

```
<data directory>/users/default/
  chat.db                conversations (SQLite)
  files/<file id>/       original attachments
  workspaces/<session>/  sandbox workspace: files/ is writable by the sandbox,
                         uploads/ holds the attachments and is read-only
  memory/memory.json     memory
```

There is a single default user; there are no accounts.

The conversation database runs in SQLite's WAL mode, so recent writes may still sit in the `-wal` file next to it, and copying `chat.db` while the backend runs can give you an incomplete copy. There are two ways to back up:

- **Stop the service** and copy the whole data directory. This is the complete backup.
- **Keep it running** and export a consistent `chat.db` with `VACUUM INTO`, then copy `files/`, `memory/` and `workspaces/` as plain files. If someone uploads or deletes an attachment while you copy, that copy may not line up:

  ```sh
  sqlite3 <data directory>/users/default/chat.db "VACUUM INTO '/path/to/backup/chat.db'"
  ```

## Security notes

- **Only for people you trust.** There is one shared password, and everyone sees the same conversations and memory.
- **The sandbox has network access by default.** `pip install` and `curl` work out of the box, and it can reach your LAN. There is no switch for this; add a Docker network rule if you need isolation.
- **No defense against prompt injection.** Page content can talk the model into running a command it should not. This is a known and accepted risk; the container is the only isolation.
- **Run the backend as a regular user.** Commands in the sandbox run with the backend's uid, so running it as root gives up that layer.
- **Keys never leave the backend.** They are not sent to the browser, not written to logs, and not put into the sandbox or its environment.

## Development

| Command              | Purpose                                                     |
| -------------------- | ----------------------------------------------------------- |
| `pnpm dev`           | Frontend dev server (8090) plus backend (8790), with reload |
| `pnpm build`         | Build the frontend into `dist/`                             |
| `pnpm start`         | Start the backend; it serves `dist/` and `/api`             |
| `pnpm type`          | TypeScript type checks                                      |
| `pnpm lint`          | oxlint                                                      |
| `pnpm format`        | Format with oxfmt                                           |
| `pnpm test`          | Backend unit and integration tests (`node --test`)          |
| `pnpm sandbox:pull`  | Pull the sandbox image published by CI                      |
| `pnpm sandbox:build` | Build the sandbox image locally                             |

In `pnpm test`, the unit tests of `tools.py` need `python3` on `PATH`; the sandbox integration tests use real Docker and need `docker` to work for your user and the `chatbot-sandbox:local` image to exist. Each group is skipped when what it needs is missing. CI runs the type checks, lint, build and all tests on pushes to `main`, on tag pushes and on pull requests ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

```text
src/        frontend (React 18, zustand, rspack), adapted from chat-demo
shared/     protocol types and pure functions shared by both sides
server/     backend
sandbox/    the sandbox image's Dockerfile and tools.py
deploy/     an example systemd unit
doc/        design documents (in Chinese), start at doc/README.md
```

## License

[MIT](LICENSE). This project is built on [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo) (MIT) and keeps its interface and most of its frontend code. Parts of the web search, page reading and sandbox tools are taken from [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (MIT).
