// The loop's agents may push their own branches and open and comment on PRs in the fork.
@reason("agents push their branches")
permit (
  principal,
  action == Loop::Action::"push",
  resource in Loop::Repo::"example/fork"
);

@reason("agents open and discuss PRs")
permit (
  principal,
  action in [Loop::Action::"open_pr", Loop::Action::"comment"],
  resource in Loop::Repo::"example/fork"
);

// The default branch is the owner's: no agent pushes to it.
@reason("main is the owner's")
forbid (principal, action == Loop::Action::"push", resource == Loop::Branch::"main");

// Merging is the owner's.
@reason("merging needs the owner")
forbid (principal, action == Loop::Action::"merge", resource);
