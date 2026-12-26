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

// Merging is the owner's: the gate passes a merge only when the owner answered a merge question
// for that exact head. A permit for merges would let the gate pass them without one.
@reason("merging needs the owner")
forbid (principal, action == Loop::Action::"merge", resource)
unless { context.owner_answered };

// Each agent session may have a token for the fork, which V3 Studio must also say is its run's
// project's repo. Name repos here in lowercase.
@reason("sessions work in the fork")
permit (
  principal,
  action == Loop::Action::"credentials",
  resource == Loop::Repo::"example/fork"
);
