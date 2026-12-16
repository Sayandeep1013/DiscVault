import { FakeBackend } from "../src/fake/FakeBackend";
import { FIXTURE_NOW, seriesFixture } from "../src/fake/fixture";
import { runContract } from "./contract";

runContract("FakeBackend", async () => {
  const fixture = seriesFixture();
  return { backend: new FakeBackend({ fixture, now: FIXTURE_NOW }), me: fixture.me };
});
