CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS articles (
  slug text PRIMARY KEY,
  category text NOT NULL,
  published_at timestamptz NOT NULL,
  title text NOT NULL,
  description text,
  link text,
  embedding vector(1536) NOT NULL
);

CREATE INDEX IF NOT EXISTS articles_embedding_hnsw
  ON articles USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS articles_fts
  ON articles USING gin (to_tsvector('english', title || ' ' || coalesce(description, '')));

CREATE INDEX IF NOT EXISTS articles_category_published
  ON articles (category, published_at DESC);
