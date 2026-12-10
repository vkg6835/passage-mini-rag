const $ = (id) => document.getElementById(id);
const passageCount = (n) => n + (n === 1 ? " passage" : " passages");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const emptyPanel = $("answer-panel").firstElementChild.cloneNode(true);
const storeKey = "passage.workspace.v1";
let saved;
try {
  saved = JSON.parse(sessionStorage.getItem(storeKey));
} catch {
  /* A fresh tab can start without storage. */
}
const key = saved?.key ?? crypto.randomUUID();
let active = saved?.active ?? null;
let source = saved?.source ?? "Pasted text";
let mode = saved?.mode === "file" ? "file" : "paste";
let busy = false;
let dirty = saved?.dirty ?? true;
let sampleQuestion = null;

function persist() {
  try {
    sessionStorage.setItem(
      storeKey,
      JSON.stringify({
        key,
        active,
        dirty,
        mode,
        source,
        title: $("doc-title").value,
        text: $("doc-text").value,
      }),
    );
  } catch {
    /* The current page still works when session storage is unavailable. */
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function sourceStatus(text, error = false) {
  const panel = $("source-status");
  panel.classList.toggle("error", error);
  panel.textContent = text;
  panel.hidden = !text;
}

function controls() {
  for (const id of [
    "doc-title",
    "doc-text",
    "upload",
    "paste-mode",
    "file-mode",
    "sample",
    "index",
    "question",
    "check",
  ])
    $(id).disabled = busy;
  $("ask").disabled =
    busy || dirty || !active?.ready || !$("question").value.trim();
  $("check").hidden = !active || active.ready || dirty;
  $("file-area").hidden = mode !== "file";
  $("paste-mode").setAttribute("aria-pressed", String(mode === "paste"));
  $("file-mode").setAttribute("aria-pressed", String(mode === "file"));
  $("counter").textContent =
    $("doc-text").value.length.toLocaleString("en-US") + " / 40,000";
  $("active-source").textContent =
    active?.ready && !dirty
      ? active.title + " · " + passageCount(active.chunks)
      : active && dirty
        ? "Index your edits to ask about this version."
        : "Index a source to begin.";
}

async function api(path, data) {
  const response = await fetch("/api/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Workspace-Key": key },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(75000),
  });
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(
      "The server could not return a response. Please try again.",
    );
  }
  if (!response.ok)
    throw new Error(body.error ?? "The request failed. Please try again.");
  return body;
}

function resetAnswer() {
  $("answer-state").textContent = "Awaiting question";
  $("answer-panel").replaceChildren(emptyPanel.cloneNode(true));
  $("results").hidden = true;
  $("results").replaceChildren();
}

function exceptionMessage(error) {
  if (error.name === "TimeoutError")
    return "This request took too long. Please try again.";
  if (error instanceof TypeError) return "Check your connection and try again.";
  return error.message;
}

function changed() {
  dirty = true;
  sampleQuestion = null;
  if (!active || !active.ready) active = null;
  sourceStatus(
    active ? "The source has edits. Index it to update the passages." : "",
  );
  resetAnswer();
  controls();
  persist();
}

async function waitForIndex() {
  const deadline = Date.now() + 150000;
  let delay = 1300;
  while (Date.now() < deadline) {
    const status = await api("status", { documentId: active.documentId });
    if (status.ready) {
      active.ready = true;
      sourceStatus(
        "Indexed · " +
          passageCount(active.chunks) +
          " · " +
          (active.elapsedMs / 1000).toFixed(2) +
          " s to submit",
      );
      persist();
      return true;
    }
    await sleep(delay);
    delay = Math.min(5000, delay * 1.5);
  }
  sourceStatus(
    "Vectorize is still indexing. You can check again without re-uploading.",
  );
  return false;
}

async function indexSource({ resume = false } = {}) {
  busy = true;
  controls();
  let runSample = false;
  try {
    if (!resume) {
      sourceStatus("Splitting the document and creating embeddings…");
      resetAnswer();
      if (!$("doc-title").value.trim()) {
        const heading = $("doc-text").value.match(/^ {0,3}#{1,6}[ \t]+(.+)$/m);
        $("doc-title").value =
          heading?.[1].trim().slice(0, 100) || "Pasted document";
      }
      const doc = await api("index", {
        title: $("doc-title").value.trim(),
        text: $("doc-text").value,
        source,
      });
      active = { ...doc, ready: false };
      dirty = false;
      persist();
    }
    sourceStatus(
      "Waiting for " + passageCount(active.chunks) + " to become searchable…",
    );
    runSample = (await waitForIndex()) && Boolean(sampleQuestion);
  } catch (error) {
    sourceStatus(exceptionMessage(error), true);
  } finally {
    busy = false;
    controls();
  }
  if (runSample) {
    $("question").value = sampleQuestion;
    sampleQuestion = null;
    await ask();
  }
}

function traceList(items, reranked) {
  const list = el("ol");
  for (const item of items) {
    const score = reranked
      ? "rerank " + item.relevance.toFixed(3) + " · retrieved #" + item.rank
      : "cosine " + item.similarity.toFixed(3);
    const li = el(
      "li",
      "",
      item.section + " · passage " + item.position + " · " + score,
    );
    li.append(
      el(
        "p",
        "",
        item.text.length > 140 ? item.text.slice(0, 140) + "…" : item.text,
      ),
    );
    list.append(li);
  }
  return list;
}

function renderAnswer(data) {
  $("answer-state").textContent = data.abstained
    ? "Insufficient evidence"
    : "Cited answer";
  const answer = el("p", "answer-text");
  if (data.abstained) answer.textContent = data.answer;
  for (const claim of data.claims) {
    answer.append(document.createTextNode(claim.answer + " "));
    const citations = new Set(
      (claim.references ?? [claim]).map((ref) => ref.citation),
    );
    for (const number of citations) {
      const cite = el("button", "cite", "[" + number + "]");
      cite.type = "button";
      cite.setAttribute("aria-label", "Read source passage " + number);
      cite.addEventListener("click", () => {
        const card = $("citation-" + number);
        card.focus({ preventScroll: true });
        card.scrollIntoView({
          behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
            ? "instant"
            : "smooth",
          block: "nearest",
        });
      });
      answer.append(cite, document.createTextNode(" "));
    }
  }
  $("answer-panel").replaceChildren(answer);
  const { usage, timings } = data;
  const metrics = el("div", "metrics");
  for (const text of [
    (timings.totalMs / 1000).toFixed(2) + " s",
    (usage.estimatedLlmTokens ? "~" : "") +
      usage.inputTokens +
      " in / " +
      usage.outputTokens +
      " out tokens",
    "Est. $" + usage.estimatedUsd.toFixed(6),
  ])
    metrics.append(el("span", "", text));
  const sources = el("section", "evidence");
  sources.append(el("h3", "", "Cited passages"));
  for (const item of data.reranked) {
    const quotes = [
      ...new Set(
        data.claims
          .flatMap((c) => c.references ?? [c])
          .filter((c) => c.citation === item.citation)
          .map((c) => c.quote),
      ),
    ];
    if (!quotes.length) continue;
    const card = el("article", "passage");
    card.id = "citation-" + item.citation;
    card.tabIndex = -1;
    card.append(
      el(
        "strong",
        "",
        "[" + item.citation + "] " + item.title + " · " + item.section,
      ),
    );
    for (const quote of quotes) card.append(el("p", "", "“" + quote + "”"));
    card.append(
      el(
        "span",
        "source-meta",
        item.source +
          " · passage " +
          item.position +
          " · characters " +
          (item.start + 1) +
          "–" +
          item.end,
      ),
    );
    const context = el("details");
    context.append(el("summary", "", "Full passage"), el("p", "", item.text));
    card.append(context);
    sources.append(card);
  }
  const trace = el("details", "trace");
  trace.open = true;
  trace.append(
    el(
      "summary",
      "",
      "Retrieval trace · " +
        data.retrieved.length +
        " retrieved → " +
        data.reranked.length +
        " reranked",
    ),
  );
  trace.append(
    el("h4", "", "Vector search · " + data.retrievalEngine),
    traceList(data.retrieved, false),
    el("h4", "", "Reranker order sent to the LLM"),
    traceList(data.reranked, true),
  );
  trace.append(
    el(
      "small",
      "",
      "Embed " +
        timings.embedMs +
        " ms · Search " +
        timings.retrieveMs +
        " ms · Rerank " +
        timings.rerankMs +
        " ms · Generate " +
        timings.answerMs +
        " ms",
    ),
  );
  $("results").replaceChildren(
    metrics,
    ...(data.abstained ? [] : [sources]),
    trace,
  );
  $("results").hidden = false;
}

async function ask() {
  if (busy || dirty || !active?.ready || !$("question").value.trim()) return;
  busy = true;
  controls();
  $("answer-state").textContent = "Searching";
  $("answer-panel").replaceChildren(
    el(
      "p",
      "notice",
      "Retrieving passages, reranking them, and checking citations…",
    ),
  );
  $("results").hidden = true;
  try {
    renderAnswer(
      await api("query", {
        documentId: active.documentId,
        question: $("question").value,
      }),
    );
  } catch (error) {
    $("answer-state").textContent = "Request failed";
    $("answer-panel").replaceChildren(
      el("p", "notice error", exceptionMessage(error)),
    );
  } finally {
    busy = false;
    controls();
  }
}

$("doc-title").value = saved?.title ?? "";
$("doc-text").value = saved?.text ?? "";
if (active && !dirty)
  sourceStatus(
    active.ready
      ? "Indexed · " + passageCount(active.chunks)
      : "Indexing is in progress. Check its status to continue.",
  );
controls();
persist();
$("doc-title").addEventListener("input", changed);
$("doc-text").addEventListener("input", () => {
  if (mode === "paste") source = "Pasted text";
  changed();
});
$("question").addEventListener("input", controls);
$("index-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void indexSource();
});
$("query-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void ask();
});
$("check").addEventListener("click", () => indexSource({ resume: true }));
for (const [id, next] of [
  ["paste-mode", "paste"],
  ["file-mode", "file"],
]) {
  $(id).addEventListener("click", () => {
    mode = next;
    controls();
    persist();
  });
}
$("upload").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    if (file.size > 160000 || !/\.(txt|md)$/i.test(file.name))
      throw new Error(
        "Choose a text or Markdown file up to 40,000 characters.",
      );
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      await file.arrayBuffer(),
    );
    if (!text.trim() || text.length > 40000)
      throw new Error("The file must contain 1 to 40,000 characters.");
    source = file.name.slice(0, 120);
    $("doc-title").value = file.name.replace(/\.[^.]+$/, "").slice(0, 100);
    $("doc-text").value = text;
    changed();
  } catch (error) {
    sourceStatus(
      error instanceof TypeError ? "Choose a UTF-8 text file." : error.message,
      true,
    );
  }
});
$("sample").addEventListener("click", async () => {
  busy = true;
  controls();
  try {
    const response = await fetch("/sample.json");
    if (!response.ok) throw new Error("The sample could not be loaded.");
    const sample = await response.json();
    mode = "paste";
    $("upload").value = "";
    source = sample.source;
    $("doc-title").value = sample.title;
    $("doc-text").value = sample.text;
    $("question").value = sample.question;
    changed();
    sampleQuestion = sample.question;
    await indexSource();
  } catch (error) {
    sourceStatus(exceptionMessage(error), true);
  } finally {
    busy = false;
    controls();
  }
});
