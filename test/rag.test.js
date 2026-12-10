import assert from "node:assert/strict";
import test from "node:test";
import { chunkDocument, WINDOW, OVERLAP } from "../src/chunks.js";
import {
  askQuestion,
  indexDocument,
  indexStatus,
  MODELS,
  verifiedClaims,
} from "../src/rag.js";
import worker from "../src/worker.js";

const key = "da999a0f-1b44-44f0-ad50-8b85d22e132a";
const otherKey = "fea59431-716e-47eb-b40f-bf218a7c26c3";
const source = {
  title: "Visitor notes",
  source: "notes.md",
  text: "# Entry\nUse the east door.\n\n# Departures\nThe last bus leaves at 18:40.",
};

// These fixtures exercise provider contracts. Live model quality is measured in evaluation/run.mjs.
function bindings() {
  const records = new Map();
  const vector = Array(384).fill(0.01);
  const env = {
    VECTOR_INDEX: {
      getByIds: async (ids) =>
        ids.flatMap((id) => (records.has(id) ? [records.get(id)] : [])),
      upsert: async (batch) => {
        for (const item of batch) records.set(item.id, item);
      },
      query: async (_, options) => ({
        matches: [...records.values()]
          .filter((v) => v.namespace === options.namespace)
          .slice(0, options.topK)
          .map((v, i) => ({
            id: v.id,
            metadata: v.metadata,
            score: 0.9 - i * 0.1,
          })),
      }),
    },
    AI: {
      run: async (model, input) => {
        if (model === MODELS.embed)
          return { data: input.text.map(() => vector) };
        if (model === MODELS.rerank)
          return {
            response: [
              { id: 1, score: 0.99 },
              { id: 0, score: 0.12 },
            ],
          };
        return {
          response: {
            claims: [
              {
                answer: "The last bus leaves at 18:40.",
                source: 1,
                quote: "The last bus leaves at 18:40.",
              },
            ],
          },
        };
      },
    },
    REQUEST_LIMIT: { limit: async () => ({ success: true }) },
  };
  return { env, records };
}

test("windows retain exact offsets, overlap and heading boundaries", () => {
  const body = Array.from({ length: 440 }, (_, i) => "w" + i).join(" ");
  const text = "# Notes\n" + body + "\n# Map\n🌿 Café entrance.";
  const chunks = chunkDocument(text, "Guide");
  assert.ok(chunks.length >= 4);
  assert.equal(chunks[0].text.split(" ").length, WINDOW);
  assert.deepEqual(
    chunks[0].text.split(" ").slice(-OVERLAP),
    chunks[1].text.split(" ").slice(0, OVERLAP),
  );
  for (const c of chunks) assert.equal(text.slice(c.start, c.end), c.text);
  assert.equal(chunks.at(-1).section, "Map");
  assert.equal(chunks.at(-1).text, "🌿 Café entrance.");
});

test("duplicate ingests reuse deterministic points; a different workspace is isolated", async () => {
  const { env, records } = bindings();
  const first = await indexDocument(env, key, source);
  const repeated = await indexDocument(env, key, source);
  assert.equal(repeated.documentId, first.documentId);
  assert.equal(repeated.reused, true);
  assert.equal(records.size, 2);
  assert.deepEqual(await indexStatus(env, key, first.documentId), {
    ready: true,
  });
  assert.deepEqual(await indexStatus(env, otherKey, first.documentId), {
    ready: false,
  });
  await assert.rejects(
    askQuestion(env, otherKey, {
      documentId: first.documentId,
      question: "When?",
    }),
    { status: 409 },
  );
});

test("an embedding failure leaves no partially indexed document", async () => {
  const { env, records } = bindings();
  const baseRun = env.AI.run;
  let batches = 0;
  env.AI.run = (...args) =>
    ++batches === 2
      ? Promise.reject(new Error("provider unavailable"))
      : baseRun(...args);
  const text = Array.from(
    { length: 15 },
    (_, i) => "# Section " + i + "\nBody.",
  ).join("\n");
  await assert.rejects(
    indexDocument(env, key, { ...source, text }),
    /provider unavailable/,
  );
  assert.equal(records.size, 0);
});

test("citations refer to reranked positions after retrieval order changes", async () => {
  const { env } = bindings();
  const doc = await indexDocument(env, key, source);
  const answer = await askQuestion(env, key, {
    documentId: doc.documentId,
    question: "When does the bus leave?",
  });
  assert.equal(answer.retrieved[0].section, "Entry");
  assert.equal(answer.reranked[0].section, "Departures");
  assert.equal(answer.reranked[0].rank, 2);
  assert.equal(answer.claims[0].citation, 1);
  assert.match(answer.answer, /18:40\. \[1\]/);
  assert.ok(answer.usage.estimatedUsd > 0);
});

test("missing support and invalid references cannot become citations", () => {
  const evidence = [{ text: "Use the east door." }];
  assert.deepEqual(verifiedClaims({ claims: [] }, evidence), []);
  assert.deepEqual(
    verifiedClaims(
      {
        claims: [
          { answer: "West.", source: 1, quote: "Use the west door." },
          { answer: "East.", source: 8, quote: "east door" },
          { answer: "East.", source: 1, quote: " " },
        ],
      },
      evidence,
    ),
    [],
  );
});

test("HTTP entry point returns actionable input and rate-limit errors", async () => {
  const { env } = bindings();
  const send = (body) =>
    worker.fetch(
      new Request("https://example.test/api/index", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Key": key },
        body,
      }),
      env,
    );
  assert.equal((await send("null")).status, 400);
  assert.equal(
    (await send(JSON.stringify({ ...source, text: "   " }))).status,
    400,
  );
  env.REQUEST_LIMIT.limit = async () => ({ success: false });
  assert.equal((await send(JSON.stringify(source))).status, 429);
});
