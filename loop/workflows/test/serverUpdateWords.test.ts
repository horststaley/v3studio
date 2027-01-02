// What the server's update makes of the updater's log, and of titles and times.
import { describe, expect, it } from "vite-plus/test";

import "./globals.ts";
import { plainTitle, updateBody, versionAt } from "../lib/serverUpdate.ts";
import { endOf } from "../lib/updater.ts";
import { sha } from "./harness.ts";

const [OLD, SECOND] = [sha("old"), sha("second")];

describe("how an update ended", () => {
  const said = (...lines: ReadonlyArray<string>) =>
    endOf([`Asking GitHub about ${SECOND}`, ...lines].join("\n"), SECOND);

  it("reads the last thing the updater said of itself", () => {
    expect(
      endOf(
        [
          "The update stopped at 'started': putting the server back",
          `The server runs ${OLD} again, with its database as it was`,
          `Asking GitHub about ${SECOND}`,
          "v3studio-update: the build failed; nothing changed",
        ].join("\n"),
        SECOND,
      ),
    ).toEqual({ end: "refused", why: "the build failed" });
    expect(said("v3studio-update: GitHub didn't answer")).toEqual({
      end: "unanswered",
      why: "GitHub didn't answer",
    });
    expect(
      said("v3studio-update: GitHub knows no such commit in owner/studio, or didn't answer"),
    ).toEqual({ end: "unanswered", why: "GitHub knows no such version, or didn't answer" });
    expect(said(`v3studio-update: ${SECOND} is older than what is installed: use --back`)).toEqual({
      end: "older",
    });
    expect(
      said(
        `v3studio-update: nothing changed: ${SECOND} has other unit or sudo files than those set up here, and they need`,
        "loop/warden/loop-warden.service",
      ),
    ).toEqual({ end: "password", files: ["loop/warden/loop-warden.service"] });
    expect(
      said(
        "Stop v3studio.service",
        "v3studio-update: couldn't put in the programs",
        "v3studio-update: THE SERVER IS NOT BACK. The copy from before is x",
      ),
    ).toEqual({ end: "stuck", why: "couldn't put in the programs" });
    expect(
      endOf(
        [
          "The update stopped at 'started': putting the server back",
          "v3studio-update: THE SERVER IS NOT BACK. The copy from before is /copies/x; journalctl --unit v3studio.service says what the server says. sudo v3studio-update --recover tries again.",
          "v3studio-update: the server has to be back first; no update was begun",
        ].join("\n"),
        SECOND,
      ),
    ).toEqual({
      end: "stuck",
      why: "the copy from before is /copies/x; journalctl --unit v3studio.service says what the server says",
    });
    expect(
      endOf("sudo: unable to resolve host example\nsudo: a password is required", SECOND),
    ).toEqual({ end: "refused", why: "a password is required" });
    expect(
      endOf(
        `sudo: studio is not allowed to execute '/usr/local/sbin/v3studio-update --wait 100 ${SECOND}' as root on example\n`,
        SECOND,
      ),
    ).toEqual({
      end: "refused",
      why: "studio is not allowed to execute '/usr/local/sbin/v3studio-update --wait 100 the new version' as root on example",
    });
    // Only a warning, as the updater went on: what it said counts.
    const warned = `sudo: unable to resolve host example\nAsking GitHub about ${SECOND}`;
    expect(endOf(warned, SECOND).end).toBe("cut");
    expect(endOf(`${warned}\nDone: the server runs ${SECOND}`, SECOND).end).toBe("done");
  });
});

describe("its words", () => {
  it("has a line on the card for every change, however many", () => {
    const at = Date.parse("2027-01-02T04:12:00Z");
    const changes = Array.from({ length: 120 }, (_, nth) => ({ title: `Change ${nth}`, at }));
    const body = updateBody(
      {
        commit: SECOND,
        at,
        since: at,
        runs: OLD,
        zone: "UTC",
        changes,
        files: [],
        units: "",
        has: "",
        repo: "owner/studio",
        user: "studio",
      },
      at,
    );
    expect(body.split("\n").filter((line) => line.startsWith("- "))).toEqual(
      changes.map(({ title }) => `- \` ${title} \``),
    );
  });
  it("makes a plain line of a title, and names a version by its time", () => {
    expect(plainTitle("feat(loop)!: a card says why (GEN-2) (#12)")).toBe("A card says why");
    expect(plainTitle("Keep: this")).toBe("Keep: this");
    const at = Date.parse("2027-01-02T04:12:00Z");
    expect(versionAt(at, "UTC", at + 1000)).toBe("the version of 04:12");
    expect(versionAt(at, "Europe/Paris", at + 86_400_000)).toBe("the version of 2 January, 05:12");
  });
});
