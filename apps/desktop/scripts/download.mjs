import * as NodeTimersPromises from "node:timers/promises";

// A download that stalls fails the try instead of hanging the build.
const TIMEOUT_MS = 120_000;
const ATTEMPTS = 4;
const FIRST_RETRY_DELAY_MS = 2_000;

/**
 * A URL's body. A network error or a 5xx answer is tried again, with a doubling wait; any other
 * HTTP error, or the last try's failure, fails the build.
 */
export async function download(
  url,
  { fetch = globalThis.fetch, wait = NodeTimersPromises.setTimeout } = {},
) {
  for (let attempt = 1; ; attempt += 1) {
    let failure;
    let retryable = true;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      failure = `HTTP ${response.status}`;
      retryable = response.status >= 500;
      // An unread body keeps its connection open until the timeout.
      await response.body?.cancel().catch(() => {});
    } catch (error) {
      failure = describe(error);
    }
    if (!retryable) throw new Error(`Downloading ${url} failed: ${failure}.`);
    if (attempt === ATTEMPTS)
      throw new Error(`Downloading ${url} failed ${ATTEMPTS} times; the last: ${failure}.`);
    const delay = FIRST_RETRY_DELAY_MS * 2 ** (attempt - 1);
    console.warn(`Downloading ${url} failed: ${failure}. Trying again in ${delay / 1000} s.`);
    await wait(delay);
  }
}

// Node's fetch says only "fetch failed"; the cause names the network error.
function describe(error) {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
  return `${error.message}${cause}`;
}
