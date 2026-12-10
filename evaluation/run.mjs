import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { MODELS } from "../src/rag.js";

const [origin, output] = process.argv.slice(2);
if (!origin)
  throw new Error(
    "Usage: npm run eval -- https://your-worker.workers.dev [results.json]",
  );
const base = new URL(origin).origin;
const key = randomUUID();
const load = async (path) =>
  JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
const [sample, gold] = await Promise.all([
  load("../public/sample.json"),
  load("./gold.json"),
]);
async function call(path, body) {
  const response = await fetch(base + "/api/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Workspace-Key": key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(85000),
  });
  const result = await response.json();
  if (!response.ok)
    throw new Error(
      path +
        " (" +
        response.status +
        "): " +
        result.error +
        " " +
        (result.requestId ?? ""),
    );
  return result;
}

const doc = await call("index", {
  title: sample.title,
  source: sample.source,
  text: sample.text,
});
const deadline = Date.now() + 180000;
while (!(await call("status", { documentId: doc.documentId })).ready) {
  if (Date.now() > deadline)
    throw new Error("Vector search did not become ready in three minutes.");
  await sleep(3000);
}
const runs = [];
for (const item of gold) {
  const result = await call("query", {
    documentId: doc.documentId,
    question: item.question,
  });
  const references = result.claims.flatMap(
    (claim) => claim.references ?? [claim],
  );
  const citedSections = references.map(
    (c) => result.reranked[c.citation - 1]?.section,
  );
  const normalize = (s) => s.replace(/\s+/gu, " ").trim();
  const validQuotes = references.every(
    (c) =>
      normalize(result.reranked[c.citation - 1]?.text ?? "").includes(
        normalize(c.quote),
      ) && Boolean(c.quote.trim()),
  );
  const correct = item.section
    ? !result.abstained &&
      item.facts.every((pattern) =>
        new RegExp(pattern, "i").test(result.answer),
      ) &&
      validQuotes &&
      citedSections.includes(item.section)
    : result.abstained && result.claims.length === 0;
  runs.push({
    question: item.question,
    expected: item.expected,
    answer: result.answer,
    retrievalEngine: result.retrievalEngine,
    retrievedHit: item.section
      ? result.retrieved.some((c) => c.section === item.section)
      : null,
    rerankedHit: item.section
      ? result.reranked.some((c) => c.section === item.section)
      : null,
    citedSections,
    correct,
    elapsedMs: result.timings.totalMs,
    estimatedUsd: result.usage.estimatedUsd,
  });
  console.log(
    (correct ? "PASS" : "FAIL") + "  " + item.question + "  " + result.answer,
  );
}
const supported = runs.filter((r) => r.retrievedHit !== null);
const summary = {
  answerSuccess: [runs.filter((r) => r.correct).length, runs.length],
  retrievalHitAt8: [
    supported.filter((r) => r.retrievedHit).length,
    supported.length,
  ],
  rerankerHitAt4: [
    supported.filter((r) => r.rerankedHit).length,
    supported.length,
  ],
};
const report = {
  measuredAt: new Date().toISOString(),
  endpoint: base,
  models: MODELS,
  passages: doc.chunks,
  summary,
  runs,
};
console.log(JSON.stringify(summary));
if (output) await writeFile(output, JSON.stringify(report, null, 2) + "\n");
if (summary.answerSuccess[0] !== runs.length) process.exitCode = 1;
