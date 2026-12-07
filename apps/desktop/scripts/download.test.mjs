import { assert, describe, it } from "vite-plus/test";

import { download } from "./download.mjs";

const SOURCE_URL = "https://example.test/pt_BR.dic";

// Answers each try with the next of `answers`: an HTTP status, or an error to throw.
function fakeFetch(answers) {
  const calls = [];
  const responses = [];
  const fetch = async (url) => {
    calls.push(url);
    const answer = answers[Math.min(calls.length, answers.length) - 1];
    if (answer instanceof Error) throw answer;
    const response = new Response(answer === 200 ? "dictionary" : "unavailable", {
      status: answer,
    });
    responses.push(response);
    return response;
  };
  return { fetch, calls, responses };
}

function recordWaits() {
  const waits = [];
  return { wait: async (ms) => void waits.push(ms), waits };
}

describe("download", () => {
  it("survives a passing 5xx", async () => {
    const { fetch, calls, responses } = fakeFetch([503, 200]);
    const { wait, waits } = recordWaits();
    const data = await download(SOURCE_URL, { fetch, wait });
    assert.equal(data.toString(), "dictionary");
    assert.equal(calls.length, 2);
    assert.deepEqual(waits, [2_000]);
    assert.isTrue(responses[0].bodyUsed, "the 503's body is cancelled before the retry");
  });

  it("survives a passing network error", async () => {
    const { fetch, calls } = fakeFetch([
      new TypeError("fetch failed", { cause: new Error("ECONNRESET") }),
      200,
    ]);
    const data = await download(SOURCE_URL, { fetch, ...recordWaits() });
    assert.equal(data.toString(), "dictionary");
    assert.equal(calls.length, 2);
  });

  it("fails at once on a 4xx", async () => {
    const { fetch, calls, responses } = fakeFetch([404]);
    const { wait, waits } = recordWaits();
    const error = await download(SOURCE_URL, { fetch, wait }).catch((caught) => caught);
    assert.equal(error.message, `Downloading ${SOURCE_URL} failed: HTTP 404.`);
    assert.equal(calls.length, 1);
    assert.deepEqual(waits, []);
    assert.isTrue(responses[0].bodyUsed, "the 404's body is cancelled");
  });

  it("fails after the last try when every answer is a 5xx", async () => {
    const { fetch, calls } = fakeFetch([503]);
    const { wait, waits } = recordWaits();
    const error = await download(SOURCE_URL, { fetch, wait }).catch((caught) => caught);
    assert.equal(error.message, `Downloading ${SOURCE_URL} failed 4 times; the last: HTTP 503.`);
    assert.equal(calls.length, 4);
    assert.deepEqual(waits, [2_000, 4_000, 8_000]);
  });
});
