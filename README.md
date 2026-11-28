# infra

Docker Compose for the multimodal RAG chatbot. It is the single entry point for the stack.

```
Flutter web (:8080) → Business Layer (:3000, HTTP) → Service Layer (:50051, gRPC) → PostgreSQL + pgvector (:5432)
                         ├─ Ollama on the host (:11434): chat, vision, embeddings
                         └─ Whisper / speaches (:8000): speech-to-text
```

The app repos are siblings of this folder: `../frontend`, `../business-layer`, `../service-layer`.

## Prerequisites

- Docker Desktop with GPU support (NVIDIA)
- Ollama on the host (0.40+), with the models pulled:

  ```
  ollama pull qwen3-embedding:0.6b
  ollama pull qwen3.5:4b
  ```

## Run

```
cp .env.example .env
docker compose up -d --build
```

First run only: download the Whisper model into the speaches container.

```
curl -X POST http://localhost:8000/v1/models/deepdml/faster-whisper-large-v3-turbo-ct2
```

If VRAM is tight (8 GB), set `WHISPER_IMAGE_TAG=latest-cpu` in `.env`.

## Useful checks

```
docker exec -it ai-test-postgres-1 psql -U rag -d rag
curl http://localhost:8000/v1/models
curl http://localhost:11434/api/version
```
