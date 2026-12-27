import * as NodeModule from "node:module";

import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { vi } from "vite-plus/test";

import * as DispatcherPages from "./DispatcherPages.ts";
import { pageText } from "./pageText.ts";
import * as Workflows from "./Workflows.ts";

// The module's own object: a spy on it reaches every import of it.
const dns = NodeModule.createRequire(import.meta.url)("node:dns") as typeof import("node:dns");
const PROJECT = ProjectId.make("project-shop");
const HTML = { "content-type": "text/html; charset=utf-8" };

/** A reader whose owner lists `sites` and whose web answers as `answer` says, with what it asked for. */
const setup = (sites: unknown, answer: (url: string) => Response = () => new Response("Hello")) => {
  const web = { sites, asked: [] as Array<{ url: string; method: string; headers: object }> };
  const stored = new Map<string, Schema.Json>();
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      web.asked.push({ url: url.href, method: request.method, headers: { ...request.headers } });
      return HttpClientResponse.fromWeb(request, answer(url.href));
    }),
  );
  const read = readerWith({ check: () => Effect.undefined }, client, web, stored);
  return { web, stored, read: (address: string) => read(PROJECT, address), readAs: read };
};

const readerWith = (
  guard: Parameters<typeof DispatcherPages.makeReader>[0],
  client: HttpClient.HttpClient,
  web: { readonly sites: unknown },
  stored = new Map<string, Schema.Json>(),
) =>
  DispatcherPages.makeReader(
    guard,
    client,
    Workflows.Workflows.of({
      ...Workflows.disabled,
      stored: (prefix) =>
        Effect.sync(() =>
          [...stored]
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => ({ key, value })),
        ),
      storeSet: (key, value) => Effect.sync(() => void stored.set(key, value)),
    }),
    {
      latest: Effect.sync(
        () =>
          new Map([
            [
              "loop",
              {
                version: 1,
                values: {
                  shared: {},
                  entries: {
                    shop: {
                      on: true,
                      values: {
                        project: PROJECT,
                        dispatcher: true,
                        ...(web.sites === undefined
                          ? {}
                          : { dispatcher_sites: web.sites as string }),
                      },
                    },
                  },
                },
              },
            ],
          ]),
      ),
    },
  );

const refusal = <A, E extends { readonly message: string }>(read: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(read), (error) => error.message);

const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

describe("DispatcherPages", () => {
  it.effect("reads a listed site's page, sending nothing but its address", () =>
    Effect.gen(function* () {
      const { web, read } = setup(
        "docs.example.com, *.example.org",
        () =>
          new Response("<title>Rates</title><p>Ten a <b>minute</b>.</p>", {
            headers: { ...HTML, "set-cookie": "seen=1" },
          }),
      );
      const page = yield* read("https://docs.example.com/rates?of=api#limits").pipe(
        Effect.withSpan("a traced call"),
      );
      expect(page).toEqual({
        address: "https://docs.example.com/rates?of=api",
        site: "docs.example.com",
        text: "Rates\n\nTen a minute.",
        cut: false,
      });
      for (const address of ["https://example.org/", "https://a.b.example.org/"])
        yield* read(address);
      expect(web.asked.map(({ method, headers }) => ({ method, headers }))).toEqual(
        web.asked.map(() => ({ method: "GET", headers: {} })),
      );
    }),
  );

  it.effect("refuses an address the owner's list doesn't allow, and asks no one for it", () =>
    Effect.gen(function* () {
      const { web, read, readAs } = setup(
        "docs.example.com *.example.org 10.0.0.1 localhost *.com",
      );
      for (const [address, says] of [
        ["https://example.com/", "example.com isn't on the list"],
        ["https://api.docs.example.com/", "api.docs.example.com isn't on the list"],
        ["https://docs.example.com.evil.example/", "docs.example.com.evil.example isn't on"],
        ["https://notexample.org/", "notexample.org isn't on the list"],
        ["https://10.0.0.1/", "10.0.0.1 isn't on the list"],
        ["https://[::1]/", "[::1] isn't on the list"],
        ["https://localhost/", "localhost isn't on the list"],
        ["http://docs.example.com/", "Only pages at an https:// address"],
        ["file:///etc/passwd", "Only pages at an https:// address"],
        ["https://me:secret@docs.example.com/", "a sign-in in it"],
        ["https://docs.example.com:8443/", "Only a site's usual port"],
        ["docs.example.com", "whole address"],
        [`https://docs.example.com/${"a".repeat(2_000)}`, "whole address"],
      ] as const) {
        expect(yield* refusal(read(address)), address).toContain(says);
      }
      expect(
        yield* refusal(readAs(ProjectId.make("project-another"), "https://docs.example.com/")),
      ).toContain("isn't on the list");
      expect(web.asked).toEqual([]);

      // The list is read at each page: empty at first, and a site taken off stops at once.
      yield* read("https://docs.example.com/");
      for (const sites of ["", undefined]) {
        web.sites = sites;
        expect(yield* refusal(read("https://docs.example.com/"))).toContain("isn't on the list");
      }
      expect(web.asked.length).toBe(1);
    }),
  );

  it.effect("follows a redirect only within the site, and names any other", () =>
    Effect.gen(function* () {
      const to: Record<string, string> = {
        "https://docs.example.com/old": "/new#part",
        "https://docs.example.com/away": "https://elsewhere.example/page",
        "https://docs.example.com/plain": "http://docs.example.com/new",
        "https://docs.example.com/inside": "https://192.168.1.1/",
        "https://docs.example.com/moved": "https://help.example.com/page",
        "https://docs.example.com/round": "https://docs.example.com/round",
      };
      const { web, read } = setup("docs.example.com help.example.com", (url) =>
        to[url] === undefined ? new Response("Here", { headers: HTML }) : redirect(to[url]),
      );
      expect((yield* read("https://docs.example.com/old")).address).toBe(
        "https://docs.example.com/new",
      );
      for (const [path, says] of [
        ["away", "elsewhere.example isn't on the list"],
        ["plain", "Only pages at an https:// address"],
        ["inside", "192.168.1.1 isn't on the list"],
        ["moved", "Read it there: https://help.example.com/page"],
        ["round", "kept sending this page on"],
      ] as const) {
        expect(yield* refusal(read(`https://docs.example.com/${path}`)), path).toContain(says);
      }
      expect(web.asked.every(({ url }) => url.startsWith("https://docs.example.com/"))).toBe(true);
    }),
  );

  it.effect("reads no more than the set size of a page, cut before it is parsed", () =>
    Effect.gen(function* () {
      let sent = 0;
      let closed = false;
      const chunk = new TextEncoder().encode("<p>word</p>".repeat(6_000));
      const { read } = setup(
        "docs.example.com",
        () =>
          new Response(
            new ReadableStream({
              pull: (controller) => {
                sent += chunk.byteLength;
                controller.enqueue(chunk);
              },
              cancel: () => {
                closed = true;
              },
            }),
            { headers: HTML },
          ),
      );
      const page = yield* read("https://docs.example.com/endless");
      expect(page.cut).toBe(true);
      expect(page.text.length).toBeLessThanOrEqual(DispatcherPages.PAGE_CHARACTERS);
      expect(closed).toBe(true);
      expect(sent).toBeLessThan(DispatcherPages.PAGE_BYTES + 4 * chunk.byteLength);
    }),
  );

  it.effect("refuses what is no public page of text", () =>
    Effect.gen(function* () {
      const answers: Record<string, () => Response> = {
        file: () => new Response("%PDF", { headers: { "content-type": "application/pdf" } }),
        private: () => new Response("Sign in", { status: 401, headers: HTML }),
        gone: () => new Response("Gone", { status: 404, headers: HTML }),
        script: () => new Response("<script>draw('page')</script>", { headers: HTML }),
        packed: () => new Response("x", { headers: { ...HTML, "content-encoding": "br" } }),
      };
      const { read } = setup("docs.example.com", (url) => answers[url.split("/").at(-1)!]!());
      for (const [path, says] of [
        ["file", "gives a file"],
        ["private", "isn't signed in (401)"],
        ["gone", "no page to give at this address (404)"],
        ["script", "no text without a browser"],
        ["packed", "only compressed"],
      ] as const) {
        expect(yield* refusal(read(`https://docs.example.com/${path}`)), path).toContain(says);
      }
    }),
  );

  it.effect("reads a set number of pages an hour, which a restart doesn't start again", () =>
    Effect.gen(function* () {
      const { web, stored, read } = setup("docs.example.com");
      yield* Effect.forEach(
        Array.from({ length: DispatcherPages.PAGES_AN_HOUR }),
        () => read("https://docs.example.com/"),
        { concurrency: "unbounded" },
      );
      const restarted = readerWith(
        { check: () => Effect.undefined },
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("Hello"))),
        ),
        web,
        stored,
      );
      expect(yield* refusal(restarted(PROJECT, "https://docs.example.com/"))).toContain(
        "The next can be read in 60 minutes",
      );
      yield* TestClock.adjust("1 hour");
      yield* restarted(PROJECT, "https://docs.example.com/");
      expect(web.asked.length).toBe(DispatcherPages.PAGES_AN_HOUR);
    }),
  );

  it.effect(
    "reaches no address in a private network or this machine's, even one a name changes to",
    () =>
      Effect.gen(function* () {
        const answers: Array<string> = [];
        let looked = 0;
        const lookup = vi.spyOn(dns, "lookup").mockImplementation(((
          _host: string,
          _options: unknown,
          callback: (error: null, found: ReadonlyArray<object>) => void,
        ) => {
          looked++;
          const address = answers.shift()!;
          callback(null, [{ address, family: address.includes(":") ? 6 : 4 }]);
        }) as never);
        NodeModule.syncBuiltinESMExports();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            lookup.mockRestore();
            NodeModule.syncBuiltinESMExports();
          }),
        );
        const transport = yield* DispatcherPages.pageTransport.pipe(
          Effect.provideService(HostProcess.NetworkInterfaces, () => ({
            lan: [
              {
                address: "2a00:1450:4001:81b::7",
                netmask: "ffff:ffff:ffff:ffff::",
                cidr: "2a00:1450:4001:81b::7/64",
                family: "IPv6" as const,
                mac: "00:00:00:00:00:00",
                internal: false,
                scopeid: 0,
              },
            ],
          })),
        );
        const client = Context.get(
          yield* Layer.build(transport.layerClient),
          HttpClient.HttpClient,
        );
        const read = readerWith(transport, client, { sites: "docs.example.com" });
        for (const [found, looks] of [
          [["192.168.1.1"], 1],
          [["127.0.0.1"], 1],
          [["169.254.169.254"], 1],
          [["fd00::1"], 1],
          // Public to look at, but on this machine's own network.
          [["2a00:1450:4001:81b::99"], 1],
          // Public when checked, private when connected to.
          [["8.8.8.8", "10.0.0.1"], 2],
          [["8.8.8.8", "2a00:1450:4001:81b::99"], 2],
        ] as const) {
          answers.splice(0, answers.length, ...found);
          looked = 0;
          expect(
            yield* refusal(read(PROJECT, "https://docs.example.com/")),
            found.join(" then "),
          ).toContain("inside a private network");
          expect(looked, found.join(" then ")).toBe(looks);
        }
      }).pipe(Effect.scoped),
  );
});

describe("pageText", () => {
  it("keeps a page's lines, lists, tables and code apart, and leaves out what no reader sees", () => {
    const html = `<!doctype html><html><head><title>Limits &amp; rates</title>
      <style>p { color: red }</style><script>var a = "<p>no</p>";</script></head><body>
      <h2>Per <em>minute</em></h2><!-- unseen --><p>Ten   calls,<br>then wait.</p>
      <ul><li>One<li><p>Two</p></ul><svg><title>icon</title><path/></svg>
      <table><tr><th>Plan</th> <th>Calls</th></tr><tr><td>Free</td><td>10</td></tr></table>
      <pre><code>a:
  b: 1
</code></pre><template><p>later</p></template><p>End`;
    expect(pageText(html, 1_000)).toEqual({
      text: [
        "Limits & rates",
        "",
        "## Per minute",
        "",
        "Ten calls,",
        "then wait.",
        "",
        "- One",
        "",
        "- Two",
        "",
        "Plan | Calls",
        "Free | 10",
        "",
        "a:",
        "  b: 1",
        "",
        "End",
      ].join("\n"),
      cut: false,
    });
    expect(pageText("<p>one two three", 7)).toEqual({ text: "one two", cut: true });
  });

  it("reads a tag with any number of attributes in one pass", () => {
    const names = Array.from({ length: 300_000 }, (_, at) => `a${at}`).join(" ");
    expect(pageText(`<p ${names}>Still here`, 100).text).toBe("Still here");
  });
});
