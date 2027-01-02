// The pictures that a check on the owner's own machine took of a PR's head (`loop/checks`), such as
// the iPhone check's. Its status links to a page, a commit that no branch has, whose
// `files/differs.txt` names the pictures that aren't as the base's.
import type { CommitStatus } from "./decide.ts";
import { type GitHubConfig, ok, withRepo } from "./github.ts";

/** How many a run brings: as many as a step may keep. The rest are on the check's page. */
const MOST = 24;
const PAGE = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/tree\/([0-9a-f]{40})$/;
const DIFFERS = /^(failed|new|changed) ([a-z0-9-]+)\/([A-Za-z0-9-]+)\.png$/;

const differing = (text: string) =>
  text.split("\n").flatMap((line) => {
    const [, kind, place, file] = DIFFERS.exec(line) ?? [];
    return kind === undefined ? [] : [{ kind, place: place!, file: file! }];
  });

/** What one shows: the file `12-thread-dark` is the page `thread`, in the dark. */
const described = (
  { kind, place, file }: ReturnType<typeof differing>[number],
  base: string,
): { readonly caption: string; readonly view: string } => {
  const [, page, view] = /^(?:FAILED-)?(?:\d+-)?(.+?)(?:-(light|dark))?$/.exec(file)!;
  const at = `${page} on ${place}`;
  return {
    caption:
      kind === "new"
        ? `${at} has no picture of ${base}'s to compare with`
        : kind === "failed"
          ? `${at} was missed: ${base}'s first if it has one, then this version`
          : `${at} looks different: ${base}'s first, then this version`,
    view: view ?? "as it was",
  };
};

/**
 * The pictures of the check `name` at `head` that aren't as the base's, each with the base's beside
 * it, and the page with all of them. Without a page, what its status says. Fails when its page is
 * another commit's, or doesn't say which differ.
 */
export const checkPictures = (
  config: GitHubConfig,
  repo: string,
  asked: { readonly name: string; readonly head: string; readonly base: string },
) =>
  withRepo(config, repo, async (call) => {
    const { statuses } = (await ok(call, `/commits/${asked.head}/status?per_page=100`)) as {
      readonly statuses: ReadonlyArray<CommitStatus>;
    };
    const status = statuses.find(({ context }) => context === asked.name);
    const [url, where, page] = PAGE.exec(status?.target_url ?? "") ?? [];
    if (url === undefined || where?.toLowerCase() !== repo.toLowerCase()) {
      return { url: null, why: status?.description ?? null, differ: 0, pictures: [] };
    }
    const { message } = (await ok(call, `/git/commits/${page}`)) as { readonly message: string };
    if (!message.trim().endsWith(`, commit ${asked.head}`)) {
      throw new Error("its page is of another commit");
    }
    const { tree } = (await ok(call, `/git/trees/${page}?recursive=1`)) as {
      readonly tree: ReadonlyArray<{ readonly path: string; readonly sha: string }>;
    };
    const files = new Map(tree.map(({ path, sha }) => [path, sha]));
    const read = async (path: string) => {
      const sha = files.get(path);
      if (sha === undefined) return undefined;
      const blob = (await ok(call, `/git/blobs/${sha}`)) as { readonly content: string };
      return Buffer.from(blob.content, "base64");
    };
    const list = await read("files/differs.txt");
    if (list === undefined) throw new Error("its page doesn't say which pictures differ");
    const differ = differing(list.toString("utf8"));
    const pictures = [];
    for (const one of differ.slice(0, MOST)) {
      const png = await read(`files/differs/${one.place}/${one.file}.png`);
      if (png !== undefined) pictures.push({ ...described(one, asked.base), png });
    }
    return { url, why: null, differ: differ.length, pictures };
  });
