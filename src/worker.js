import {
  askQuestion,
  indexDocument,
  indexStatus,
  RequestError,
} from "./rag.js";

const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith("/api/")) return env.ASSETS.fetch(request);
    const requestId = crypto.randomUUID();
    const started = performance.now();
    let status = 200;
    try {
      if (path === "/api/health" && request.method === "GET")
        return Response.json(
          {
            service: "passage",
            configured: Boolean(env.AI && env.VECTOR_INDEX && env.RECENT_INDEX),
          },
          { headers },
        );
      if (!["/api/index", "/api/status", "/api/query"].includes(path))
        throw new RequestError(404, "Unknown API route.");
      if (request.method !== "POST")
        throw new RequestError(405, "Use a POST request.");
      if (
        !request.headers
          .get("content-type")
          ?.toLowerCase()
          .startsWith("application/json")
      )
        throw new RequestError(415, "Send a JSON document.");
      if (
        request.headers.get("origin") &&
        request.headers.get("origin") !== new URL(request.url).origin
      )
        throw new RequestError(403, "Open Passage to use this workspace.");
      const key = request.headers.get("X-Workspace-Key");
      if (!key || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(key))
        throw new RequestError(400, "A workspace key is required.");
      if (path !== "/api/status") {
        const visitor = request.headers.get("CF-Connecting-IP") ?? key;
        const limit = await env.REQUEST_LIMIT.limit({ key: visitor });
        if (!limit.success)
          throw new RequestError(
            429,
            "Too many requests this minute. Try again shortly.",
          );
      }
      if (Number(request.headers.get("content-length")) > 260000)
        throw new RequestError(413, "The document is too large.");
      const reader = request.body?.getReader();
      if (!reader) throw new RequestError(400, "Send a JSON object.");
      const decoder = new TextDecoder();
      let body = "",
        bytes = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > 260000) {
          await reader.cancel();
          throw new RequestError(413, "The document is too large.");
        }
        body += decoder.decode(value, { stream: true });
      }
      let input;
      try {
        input = JSON.parse(body + decoder.decode());
      } catch {
        throw new RequestError(400, "Send valid JSON.");
      }
      if (!input || typeof input !== "object" || Array.isArray(input))
        throw new RequestError(400, "Send a JSON object.");
      let result;
      if (path === "/api/index") result = await indexDocument(env, key, input);
      else if (path === "/api/status")
        result = await indexStatus(env, key, input.documentId);
      else result = await askQuestion(env, key, input);
      return Response.json(result, { headers });
    } catch (error) {
      const limited =
        error.status === 429 ||
        /rate limit|quota exceeded|exceeded.*neuron/i.test(error.message ?? "");
      status =
        error instanceof RequestError ? error.status : limited ? 429 : 502;
      const message =
        error instanceof RequestError
          ? error.message
          : limited
            ? "The provider quota is busy. Try again later."
            : "The model or vector database could not finish this request. Please try again.";
      return Response.json({ error: message, requestId }, { status, headers });
    } finally {
      console.info(
        JSON.stringify({
          requestId,
          path,
          status,
          elapsedMs: Math.round(performance.now() - started),
        }),
      );
    }
  },
};
