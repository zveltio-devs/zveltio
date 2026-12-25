# Self-hosted AI

The `ai` extension can answer from a model that runs on your own hardware: no
API key, no cost per token, and no prompt or record leaves your servers.
`docker-compose.ai.yml` adds [Ollama](https://ollama.com), which serves the
models, beside the engine.

---

## 1. Start Ollama

```bash
docker compose -f docker-compose.yml -f docker-compose.ai.yml up -d
```

The first start downloads the models named in `OLLAMA_PULL_MODELS` (2 GB for the
default, `llama3.2`). Follow it with `docker compose logs -f ollama-models`; that
container ends when the download has.

On a native install, install Ollama itself (<https://ollama.com/download>) and
run `ollama pull llama3.2`.

## 2. Allow the engine to reach it

An extension reaches only the hosts the operator allows (ADR 0026). In Studio,
Marketplace, the card of the `ai` extension, *Egress slots*: bind the authority
below to `provider`, and tick *Private network*, because the address is
inside your own. The change needs a god account and a step-up.

| Install | Authority | Base URL |
|---|---|---|
| Docker Compose | `ollama:11434` | `http://ollama:11434/v1` |
| Native | `localhost:11434` | `http://localhost:11434/v1` |

## 3. Add the provider

In Studio, the AI providers: add one of the kind **Ollama (local)** with the base
URL of the table (with its `/v1`), the default model `llama3.2`, no API key, and
make it the default one.

---

## Settings

In `.env`:

```dotenv
# Port on the host, on the loopback interface only
OLLAMA_PORT=11434

# Comma-separated models to download at start
OLLAMA_PULL_MODELS=llama3.2

# Requests answered at once
OLLAMA_NUM_PARALLEL=2

# How long a model stays in memory after a request (0 unloads it at once)
OLLAMA_KEEP_ALIVE=5m
```

Another model later, with no restart:

```bash
docker compose exec ollama ollama pull mistral
```

---

## GPU

The overlay runs on the CPU, so it starts on any host. For an NVIDIA GPU install
the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html)
and add to `docker-compose.override.yml`:

```yaml
services:
  ollama:
    gpus: all
```

Compose reads that file on its own only when no `-f` is given, so name it too:

```bash
docker compose -f docker-compose.yml -f docker-compose.ai.yml \
  -f docker-compose.override.yml up -d
```

Docker refuses to start a container that asks for a GPU on a host without one.
For an AMD GPU use the image `ollama/ollama:rocm` with the devices `/dev/kfd` and
`/dev/dri`. On a Mac, Docker cannot reach the GPU: run Ollama natively and use
`host.docker.internal:11434` as the authority.

---

## Choosing a model

| Model | Size | Use case |
|---|---|---|
| `llama3.2` | 2.0 GB | Fast, the default |
| `phi3.5` | 2.2 GB | Very fast, simple prompts |
| `mistral` | 4.1 GB | Follows instructions well, good JSON |
| `llama3.1:8b` | 4.7 GB | Better reasoning, still usable on a CPU |
| `deepseek-r1:7b` | 4.7 GB | Reasoning, 8 GB of RAM |
| `gemma2:9b` | 5.4 GB | Several languages |
| `deepseek-r1:14b` | 9.0 GB | Better answers, 16 GB of RAM or a GPU |
| `deepseek-coder-v2:16b` | 9.1 GB | Code; a GPU is strongly recommended |

---

## Troubleshooting

**The answer fails with the name of the slot.** The host is not bound to the
extension's `provider` slot, or *Private network* is not ticked (step 2).

**HTTP 404 from the provider.** The base URL lacks `/v1`, or the model is not
downloaded: `docker compose exec ollama ollama list`.

**The download fails.** `docker compose logs ollama-models` says why, most often
the disk: a model needs its size free in Docker's volume. It is tried again by
itself.

**Out of memory while answering.** Take a smaller model, or set
`OLLAMA_NUM_PARALLEL=1`.
