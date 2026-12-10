# Passage

Passage is Vishal Gautam’s Mini RAG assessment for Predusk. Paste a document or upload a UTF-8 text or Markdown file, index it, and ask a question. Each inline citation opens the supporting quote, the full passage, and its position in the document.

[Live app](https://passage-mini-rag.passage-mini-rag.workers.dev) · [Public GitHub repository](https://github.com/vkg6835/passage-mini-rag) · [Vishal Gautam’s résumé](https://drive.google.com/file/d/1OVGw43OuuLigHA0R6PkwhMMCmSo1PBUQ/view?usp=sharing)

Choose **Try a sample** to index the original Northbank field station handbook and ask its first question. **Retrieval trace** shows the vector search order alongside the passages the reranker selected for generation. To use your own text, paste it, choose **Index document**, then enter a question. You can supply a title or let the app use the first Markdown heading.

## Architecture

```mermaid
flowchart LR
    U[Browser] -->|Document| W[Cloudflare Worker]
    W --> C[Section-aware chunking]
    C --> E[BGE small embeddings]
    E -->|Upsert| V[(Cloudflare Vectorize)]
    E -->|24-hour copy| S[(Cloudflare SQLite Durable Object)]
    U -->|Question| W
    W --> Q[BGE query embedding]
    Q -->|Cosine search| V
    V -->|Top 8 passages| R[BGE cross-encoder]
    Q -->|During index propagation| S
    S -->|Exact cosine top 8| R
    R -->|Top 4 passages| L[Llama 3.3 70B]
    L --> G[Validate source IDs and quotes]
    G -->|Cited answer or insufficient evidence| U
```

The Worker serves the frontend and accesses the model and database bindings on the server. The browser sends requests to the same origin. Cloudflare hosts the vector database, embeddings, cross-encoder, and language model. Provider credentials are confined to deployment tooling. [.env.example](.env.example) · [Deployment configuration](wrangler.jsonc)

## Index and retrieval settings

| Setting | Implementation |
| --- | --- |
| Vector database | Cloudflare Vectorize v2, index `passage-chunks-v1`, 384 dimensions, cosine distance |
| Embeddings | Workers AI `@cf/baai/bge-small-en-v1.5`. Passages include their section title. Queries use the BGE retrieval instruction. |
| Chunking | Keep Markdown heading boundaries. Use up to 192 word/punctuation units with 24 units of overlap (12.5%). Cap each span at 1,400 UTF-16 code units and reduce overlap proportionally for shortened windows. Short sections stay whole. |
| Metadata | Each vector stores `source`, `title`, `section`, one-based passage `position`, passage `count`, `text`, and zero-based half-open character offsets `start` and `end` in the line-ending-normalized document. |
| Document identity | A content hash covers the title, source label, and normalized text. The namespace combines this hash with a random workspace key held in the browser tab. Only the byte-identical bundled public handbook uses a shared namespace, so reviewers can try it immediately. |
| Upserts | Each point ID contains the namespace and position. Batch embedding runs before one Vectorize upsert. The server also writes the same vectors and metadata transactionally to a SQLite-backed Durable Object for that document. Repeating the same upload reuses indexed points. Editing the source selects a new document version. |
| Index readiness | The SQLite transaction makes a new upload searchable immediately. When its 24-hour copy expires, readiness checks the first and last Vectorize point and performs a search in the namespace. |
| Retrieval | Query Vectorize for the top 8 nearest passages in the active namespace. While a mutation propagates or Vectorize is temporarily unavailable, the hosted SQLite database computes exact cosine scores over the same persisted embeddings. The trace names the database that returned the candidates. |
| Reranking | Workers AI `@cf/baai/bge-reranker-base` scores question/passage pairs and selects up to 4. The trace shows original ranks, cosine scores, reranked order, and relevance scores. |
| Generation | Workers AI `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, temperature 0, maximum 420 output tokens, one short claim per line with one or more passage/sentence IDs. |

The server gives each sentence in the reranked evidence a passage/sentence ID. It discards statements with unknown references and retrieves the exact quoted text directly from the stored passage. The UI displays passage numbers such as `[1]` and the supporting sentences for each statement. If no supported claim remains, the UI reports insufficient evidence and keeps the retrieval trace available.

## Quick start

Use Node.js 22.19 or newer and a Cloudflare account with Workers AI and Vectorize access. A free account can run the assessment. The first deployment to a new account may require choosing a `workers.dev` subdomain.

```sh
npm ci
npx wrangler login
npm run setup:index
npm run dev
```

Create the index once per account. If it already exists, verify its name, dimension count, and metric against the table above. Wrangler prints the local URL. Development uses the same remote AI and Vectorize bindings as production, so indexing and queries use the account’s quota. Wrangler runs the temporary SQLite database locally in development.

```sh
npm test
npm run deploy
```

For CI, store `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the CI secret store. The token needs access to deploy the Worker, apply its SQLite Durable Object migration, and use the AI and Vectorize resources. Interactive development uses Wrangler login.

## Evaluation

The gold set contains five answerable questions and one unsupported question over a 12-section handbook. Each supported question has an expected fact and a labeled source section. The evaluation measures section hit rate at 8 and 4, answer success, and abstention. A supported answer passes when it contains the expected facts, cites the labeled section, and includes a quote found in the cited passage. [Gold questions and answers](evaluation/gold.json) · [Source document](public/sample.json)

The production run on 11 December 2026 (IST) passed **6 of 6 cases**. All six queries used Cloudflare Vectorize.

| Live check | Result |
| --- | --- |
| Correct source section in the 8 retrieved passages | 5 / 5 |
| Correct source section retained in the 4 reranked passages | 5 / 5 |
| Correct answer with a citation to the labeled section | 5 / 5 |
| Unsupported question answered with insufficient evidence | 1 / 1 |

Server-side query times ranged from 0.91 to 1.80 seconds. Desktop Chrome verified the sample question, a clickable citation, and both ranking lists. A separate mobile Chrome check uploaded a new Markdown file and received a cited answer from its freshly stored vectors using exact SQLite search. Both browser checks recorded zero console errors. [Recorded production answers, timings and scores](evaluation/results.json)

```sh
npm run eval -- https://passage-mini-rag.passage-mini-rag.workers.dev evaluation/results.json
```

This command indexes or reuses the public handbook, checks search readiness, queries the actual models, and records individual answers, the database used, and aggregate scores. `npm test` runs separate deterministic regression tests covering chunk overlap, partial failures, workspace isolation, idempotence, rerank-to-citation mapping, and HTTP error handling.

## Timing and estimated cost

Each answer includes server-side elapsed time, per-stage timings, LLM input/output tokens, and a USD estimate. LLM token counts use provider usage when supplied. The fallback and the embedding/reranking estimates use one token per four UTF-8 bytes. At the published rates, a million tokens costs USD 0.020 for embeddings and USD 0.003 for reranking. Generation costs USD 0.293 per million input tokens and USD 2.253 per million output tokens. The estimate covers that query’s model calls before any free allowance. Indexing, storage, and network charges are outside this estimate. [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) · [Vectorize pricing](https://developers.cloudflare.com/vectorize/platform/pricing/)

## Remarks

- One active document keeps the search scope clear. Uploads accept up to 40,000 characters and 80 chunks. The browser tab retains its workspace key and draft across reloads. Closing the tab can lose access to that workspace. Indexed passages persist in the cloud index.
- The embedder accepts up to 512 model tokens. Short section-aware windows leave room for headings and question/passage pairs during reranking. The chunker counts lexical units, splits long unbroken strings, and bounds span length. Dense technical or non-English text can still tokenize differently. [Embedding model](https://developers.cloudflare.com/workers-ai/models/bge-small-en-v1.5/)
- The sample and evaluation are English. Six cases check the essential path. A broader evaluation would add long documents, paraphrases, contradictory sources, and questions requiring evidence from multiple sections.
- Vectorize commits mutations asynchronously. Its update delay exceeded three minutes during testing. A per-document SQLite table stores at most 80 rows and evaluates cosine similarity in SQL while new vectors propagate. A Durable Object alarm removes that temporary table after 24 hours. Vectorize retains the durable index. [Vectorize write behavior](https://developers.cloudflare.com/vectorize/best-practices/insert-vectors/)
- The free AI allowance is 10,000 neurons per day. Index and query requests share a limit of 16 per visitor IP per minute at each Cloudflare location. The frontend shows provider, quota, and indexing errors. Structured logs record request IDs, paths, durations, and status codes.
- Resolving evidence IDs against the original passages prevents the model from fabricating quotation text or citation targets. A paraphrase can still misinterpret a valid quote, so the full source passage is available for inspection. Next steps would include workspace deletion and retention controls for longer-lived use.

## Credits

The application code, interface, handbook, and gold questions were written for this assessment. Cloudflare supplies the hosting and model APIs. The BGE models are from BAAI and Llama is from Meta. The interface includes locally hosted OFL-licensed DM Sans and Instrument Serif fonts distributed by Fontsource. [Reranker](https://developers.cloudflare.com/workers-ai/models/bge-reranker-base/) · [Answer model](https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/) · [Font licenses](public/fonts/)
