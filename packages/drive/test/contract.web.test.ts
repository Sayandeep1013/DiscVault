import { FIXTURE_NOW, seriesFixture } from "../src/fake/fixture";
import { WebBackend } from "../src/web/WebBackend";
import { runContract } from "./contract";
import { createMockApi } from "./mock-api";

// WebBackend against a stand-in for the real HTTP API (the real routes' JSON shapes and status codes).
// The files cache is off so every list sees the latest state, as after an invalidation.
runContract("WebBackend (mocked /api/v2)", async () => {
  const fixture = seriesFixture();
  const api = createMockApi(fixture, () => FIXTURE_NOW);
  return { backend: new WebBackend({ fetch: api.fetch, filesCacheMs: 0 }), me: fixture.me };
});
