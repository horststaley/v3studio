/** A stand-in for `loop-vault` in tests: it records each line it gets and answers as told. */
import * as NodeNet from "node:net";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const startTestStore = Effect.fn("startTestStore")(function* (
  answer: (line: string) => string | null | Promise<string | null>,
) {
  const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "logins-",
  });
  const socketPath = (yield* Path.Path).join(folder, "sock");
  const lines: Array<string> = [];
  const server = NodeNet.createServer((socket) => {
    let text = "";
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8").on("data", async (part: string) => {
      text += part;
      if (!text.endsWith("\n")) return;
      lines.push(text.slice(0, -1));
      const reply = await answer(text);
      if (reply === null) socket.destroy();
      else socket.end(reply);
    });
  });
  const listen = (where: string | number) =>
    Effect.callback<string, NodeJS.ErrnoException>((resume) => {
      const refused = (error: NodeJS.ErrnoException) => resume(Effect.fail(error));
      server.once("error", refused);
      server.listen(where, () => {
        server.off("error", refused);
        const address = server.address();
        // Node connects to a path that is a number as to a port.
        resume(Effect.succeed(typeof address === "string" ? address : String(address?.port)));
      });
    });
  const path = yield* Effect.acquireRelease(
    // A sandbox may forbid Unix sockets; a port of this machine carries the same lines.
    listen(socketPath).pipe(Effect.catch(() => listen(0))),
    () => Effect.sync(() => server.close()),
  );
  return { path, lines };
});
