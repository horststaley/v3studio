import * as NodeNet from "node:net";
import type * as NodeOS from "node:os";

import type { ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";
import { dispatcherEntryIn } from "./http.ts";
import { pageText } from "./pageText.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowSettings from "./WorkflowSettings.ts";

/** How many pages a project's dispatcher may read in any hour. */
export const PAGES_AN_HOUR = 30;
/** How much of a page is fetched; the rest is never read, let alone parsed. */
export const PAGE_BYTES = 2 * 1024 * 1024;
/** How much of a page's text the dispatcher gets. */
export const PAGE_CHARACTERS = 50_000;
/** The longest address a page may have. */
export const ADDRESS_LIMIT = 2_000;
const REDIRECTS = 5;
const PAGE_WAITS = "20 seconds";
const HOUR_MS = 60 * 60_000;

/** A site as the owner lists it: its whole name, or `*.` and a name for it and every site under it. */
const SITE = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/;

/** The sites a "Sites it may read" setting names; what is no site's name counts for none. */
export const sitesIn = (setting: unknown): ReadonlyArray<string> =>
  typeof setting === "string"
    ? setting
        .toLowerCase()
        .split(/[\s,]+/)
        .filter((site) => SITE.test(site))
    : [];

const siteListed = (sites: ReadonlyArray<string>, host: string) =>
  sites.some((site) =>
    site.startsWith("*.") ? host === site.slice(2) || host.endsWith(site.slice(1)) : host === site,
  );

/** Why a page was not read, in words for the dispatcher. */
export class PageRefusedError extends Schema.TaggedError<PageRefusedError>()("PageRefusedError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const refused = (message: string, cause?: unknown) =>
  new PageRefusedError({ message, ...(cause === undefined ? {} : { cause }) });

export interface Page {
  /** The address the text came from, after any redirect within its site. */
  readonly address: string;
  readonly site: string;
  readonly text: string;
  /** Whether the page went on past what is given. */
  readonly cut: boolean;
}

export class DispatcherPages extends Context.Service<
  DispatcherPages,
  {
    /** Reads a public web page for project `projectId`'s dispatcher, from a site its owner lists. */
    readonly read: (projectId: ProjectId, address: string) => Effect.Effect<Page, PageRefusedError>;
  }
>()("t3/workflows/DispatcherPages") {}

/** Where the times of a project's page reads in the last hour are kept, so a restart keeps the limit. */
const pagesKey = (projectId: string) => `dispatcher/${projectId}/pages`;
const decodeTimes = Schema.decodeUnknownOption(Schema.Array(Schema.Number));

const NOT_PUBLIC = "is not a public address";

/** The reader over what it asks: the address check and client, the store its count is kept in, and the saved settings. */
export const makeReader = (
  guard: Pick<ReturnType<typeof McpWebhookTransport.make>, "check">,
  http: HttpClient.HttpClient,
  workflows: Workflows.Workflows["Service"],
  settings: Pick<WorkflowSettings.SettingsStore, "latest">,
) => {
  const counting = Semaphore.makeUnsafe(1);

  /** An address the tool may ask for: read from the owner's list as it is saved now. */
  const allowed = Effect.fnUntraced(function* (projectId: ProjectId, url: URL) {
    if (url.protocol !== "https:") {
      return yield* refused(`Only pages at an https:// address can be read. Nothing was read.`);
    }
    if (url.username !== "" || url.password !== "") {
      return yield* refused("An address with a sign-in in it can't be read. Nothing was read.");
    }
    if (url.port !== "") {
      return yield* refused(
        `Only a site's usual port can be read, not ${url.host}. Nothing was read.`,
      );
    }
    const entry = dispatcherEntryIn(yield* settings.latest, projectId);
    if (!siteListed(sitesIn(entry?.values["dispatcher_sites"]), url.hostname)) {
      return yield* refused(
        `${url.hostname} isn't on the list of sites the owner lets you read, so nothing was read from it. If you need it, tell the owner why and ask them to add ${url.hostname} to "Sites it may read" in this project's workflow settings.`,
      );
    }
  });

  /** Counts a page against the hour, or says when the next may be read. */
  const count = Effect.fnUntraced(
    function* (projectId: ProjectId) {
      const key = pagesKey(projectId);
      const now = yield* Clock.currentTimeMillis;
      const stored = yield* workflows.stored(key);
      const kept = decodeTimes(stored.find((entry) => entry.key === key)?.value);
      const times = Option.getOrElse(kept, () => []).filter((at) => at > now - HOUR_MS);
      if (times.length >= PAGES_AN_HOUR) {
        const minutes = Math.max(1, Math.ceil((Math.min(...times) + HOUR_MS - now) / 60_000));
        return yield* refused(
          `You have read ${PAGES_AN_HOUR} pages in the last hour, the most allowed. The next can be read in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
        );
      }
      yield* workflows.storeSet(key, [...times, now]);
    },
    Effect.catchTags({ WorkflowInputError: (error) => Effect.fail(refused(error.message, error)) }),
    counting.withPermits(1),
  );

  /** One request with nothing in it but the address: no header of ours, no cookie, no trace. */
  const get = (url: URL) =>
    guard.check(url).pipe(
      Effect.andThen(http.execute(HttpClientRequest.get(url.href))),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.mapError((error) => {
        const reason =
          error._tag === "WebhookAddressRejected"
            ? error.message
            : String((error.reason as { readonly cause?: unknown }).cause);
        return refused(
          reason.includes(NOT_PUBLIC)
            ? `${url.hostname} leads to an address inside a private network, which can't be read. Nothing was read.`
            : `${url.hostname} couldn't be reached. Nothing was read.`,
          error,
        );
      }),
    );

  /** At most `PAGE_BYTES` of a body; the rest is left unread and its connection closed. */
  const body = <E>(stream: Stream.Stream<Uint8Array, E>, limit: number) =>
    Effect.suspend(() => {
      const chunks: Array<Uint8Array> = [];
      let size = 0;
      return stream.pipe(
        Stream.takeUntil((chunk) => {
          if (size < limit) chunks.push(chunk.subarray(0, limit - size));
          size += chunk.byteLength;
          return size > limit;
        }),
        Stream.runDrain,
        Effect.map(() => ({ bytes: Buffer.concat(chunks), cut: size > limit })),
      );
    });

  const fetched = Effect.fnUntraced(function* (projectId: ProjectId, asked: URL) {
    let url = asked;
    for (let hop = 0; hop <= REDIRECTS; hop++) {
      const response = yield* get(url);
      const drop = body(response.stream, 0).pipe(Effect.ignore);
      const site = url.hostname;
      if (response.status >= 300 && response.status < 400) {
        yield* drop;
        const location = response.headers["location"];
        const next =
          location !== undefined && URL.canParse(location, url.href)
            ? new URL(location, url.href)
            : undefined;
        if (next === undefined || next.href.length > ADDRESS_LIMIT) {
          return yield* refused(
            `${site} sends readers of this page on, but not to a usable address.`,
          );
        }
        next.hash = "";
        // Asked for by its own address, so every site read is one the thread shows was asked for.
        yield* allowed(projectId, next).pipe(
          Effect.mapError((error) =>
            refused(`This page now sends readers to ${next.host}. ${error.message}`),
          ),
        );
        if (next.hostname !== site) {
          return yield* refused(
            `This page has moved to another site on the owner's list. Read it there: ${next.href}`,
          );
        }
        url = next;
        continue;
      }
      if (response.status !== 200) {
        yield* drop;
        return yield* refused(
          response.status === 401 || response.status === 403
            ? `${site} doesn't give this page to a reader who isn't signed in (${response.status}).`
            : `${site} has no page to give at this address (${response.status}).`,
        );
      }
      const [type = "", ...parameters] = (response.headers["content-type"] ?? "")
        .toLowerCase()
        .split(";")
        .map((one) => one.trim());
      const html = type === "text/html" || type === "application/xhtml+xml";
      if (
        !html &&
        !/^(?:text\/[\w.+-]+|application\/(?:[\w.-]+\+)?(?:json|xml|yaml))$/.test(type)
      ) {
        yield* drop;
        return yield* refused(`${site} gives a file at this address, not a page of text.`);
      }
      const encoding = response.headers["content-encoding"] ?? "identity";
      if (encoding.toLowerCase() !== "identity") {
        yield* drop;
        return yield* refused(`${site} gives this page only compressed, which can't be read.`);
      }
      const read = yield* body(response.stream, PAGE_BYTES).pipe(
        Effect.mapError((cause) => refused(`${site} stopped partway through this page.`, cause)),
      );
      const charset = parameters.find((one) => one.startsWith("charset="))?.slice(8);
      const decoded = decode(read.bytes, charset?.replaceAll('"', ""));
      const page = html
        ? pageText(decoded, PAGE_CHARACTERS)
        : { text: decoded.slice(0, PAGE_CHARACTERS), cut: decoded.length > PAGE_CHARACTERS };
      if (page.text.trim() === "") {
        return yield* refused(
          `This page on ${site} has no text without a browser to draw it, so there is nothing to read.`,
        );
      }
      return { address: url.href, site, text: page.text, cut: page.cut || read.cut };
    }
    return yield* refused(`${asked.hostname} kept sending this page on, so it wasn't read.`);
  });

  return Effect.fn("DispatcherPages.read")(function* (projectId: ProjectId, address: string) {
    if (address.length > ADDRESS_LIMIT || !URL.canParse(address)) {
      return yield* refused(
        `Give the page's whole address, starting with https://, at most ${ADDRESS_LIMIT} characters long.`,
      );
    }
    const url = new URL(address);
    url.hash = "";
    yield* allowed(projectId, url);
    yield* count(projectId);
    return yield* fetched(projectId, url).pipe(
      Effect.timeoutOrElse({
        duration: PAGE_WAITS,
        orElse: () => Effect.fail(refused(`${url.hostname} took too long to answer.`)),
      }),
    );
  });
};

const decoderOf = (charset: string) => {
  try {
    return new TextDecoder(charset);
  } catch {
    return new TextDecoder();
  }
};
/** The text of `bytes` as `charset` names it, or as UTF-8; a character cut in half at the end is left out. */
const decode = (bytes: Uint8Array, charset = "utf-8") =>
  decoderOf(charset).decode(bytes, { stream: true });

/** Whether an address is in a network this machine is on, however public it looks: its own among them. */
const inOwnNetwork =
  (networkInterfaces: () => ReturnType<typeof NodeOS.networkInterfaces>) =>
  (address: string): boolean => {
    const own = new NodeNet.BlockList();
    for (const entry of Object.values(networkInterfaces()).flat()) {
      if (!entry) continue;
      const family = entry.family === "IPv6" ? "ipv6" : "ipv4";
      own.addAddress(entry.address, family);
      const prefix = Number(entry.cidr?.split("/")[1]);
      if (prefix > 0) own.addSubnet(entry.address, prefix, family);
    }
    return own.check(address, NodeNet.isIPv6(address) ? "ipv6" : "ipv4");
  };

/** The address check and the client held to it, for pages: public addresses outside this machine's networks. */
export const pageTransport = Effect.map(HostProcess.NetworkInterfaces, (networkInterfaces) =>
  McpWebhookTransport.make([], inOwnNetwork(networkInterfaces)),
);

export const layer = Layer.effect(
  DispatcherPages,
  Effect.gen(function* () {
    const transport = yield* pageTransport;
    const client = Context.get(yield* Layer.build(transport.layerClient), HttpClient.HttpClient);
    const workflows = yield* Workflows.Workflows;
    const settings = yield* WorkflowSettings.makeStore;
    return DispatcherPages.of({ read: makeReader(transport, client, workflows, settings) });
  }),
);
