-- Database per service. Runs once, when the Postgres volume is first created.
-- Each service's Prisma migrations then create its own tables.
CREATE DATABASE rag_knowledge;    -- knowledge-service (documents, chunks, pgvector)
CREATE DATABASE rag_conversation; -- conversation-service (conversations, messages)
