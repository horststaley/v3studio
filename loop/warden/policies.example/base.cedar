// The loop's agents may push their own branches and open and comment on PRs in the fork.
@reason("agents push ticket branches")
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

// Merging is the owner's.
@reason("merging needs the owner")
forbid (principal, action == Loop::Action::"merge", resource);
