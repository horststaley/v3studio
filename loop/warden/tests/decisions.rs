//! Default deny, forbid wins, and the schema, checked against Cedar itself.

use std::collections::BTreeMap;

use cedar_policy::{PolicySet, ValidationMode, Validator};
use loop_warden::policy::{MAX_POLICY_BYTES, MAX_POLICY_FILES, MAX_REASONS, Policies, schema};
use loop_warden::request::{Check, Resource, ResourceKind};
use proptest::prelude::*;

const ACTIONS: [&str; 6] = [
    "push",
    "open_pr",
    "comment",
    "merge",
    "run_workflow",
    "credentials",
];
const PRINCIPALS: [&str; 2] = ["a", "b"];
const REPOS: [&str; 2] = ["o/r1", "o/r2"];
const RUNS: [&str; 2] = ["r1", "r2"];

fn kind_for(action: &str) -> ResourceKind {
    match action {
        "push" => ResourceKind::Branch,
        "comment" | "merge" => ResourceKind::PullRequest,
        _ => ResourceKind::Repo,
    }
}

fn check(principal: &str, action: &str, repo: &str, run: &str) -> Check {
    let kind = kind_for(action);
    let (id, repo_field) = match kind {
        ResourceKind::Repo => (repo.to_owned(), None),
        ResourceKind::Branch => ("b".to_owned(), Some(repo.to_owned())),
        ResourceKind::PullRequest => (format!("{repo}#1"), Some(repo.to_owned())),
    };
    Check {
        run: run.to_owned(),
        pr: None,
        principal: principal.to_owned(),
        action: action.to_owned(),
        resource: Resource {
            kind,
            id,
            repo: repo_field,
        },
    }
}

/// One policy, described so the test can say by itself whether it matches a request.
#[derive(Debug, Clone)]
struct Rule {
    forbid: bool,
    principal: Option<usize>,
    action: Option<usize>,
    repo: Option<usize>,
    run: Option<usize>,
}

impl Rule {
    fn source(&self) -> String {
        let principal = self.principal.map_or("principal".to_owned(), |p| {
            format!("principal == Loop::Agent::\"{}\"", PRINCIPALS[p])
        });
        let action = self.action.map_or("action".to_owned(), |a| {
            format!("action == Loop::Action::\"{}\"", ACTIONS[a])
        });
        let resource = self.repo.map_or("resource".to_owned(), |r| {
            format!("resource in Loop::Repo::\"{}\"", REPOS[r])
        });
        let when = self.run.map_or(String::new(), |r| {
            format!(" when {{ context.run_id == \"{}\" }}", RUNS[r])
        });
        let effect = if self.forbid { "forbid" } else { "permit" };
        format!("{effect} ({principal}, {action}, {resource}){when};\n")
    }

    fn matches(&self, p: usize, a: usize, r: usize, run: usize) -> bool {
        self.principal.is_none_or(|x| x == p)
            && self.action.is_none_or(|x| x == a)
            && self.repo.is_none_or(|x| x == r)
            && self.run.is_none_or(|x| x == run)
    }
}

fn rule() -> impl Strategy<Value = Rule> {
    (
        any::<bool>(),
        proptest::option::of(0..PRINCIPALS.len()),
        proptest::option::of(0..ACTIONS.len()),
        proptest::option::of(0..REPOS.len()),
        proptest::option::of(0..RUNS.len()),
    )
        .prop_map(|(forbid, principal, action, repo, run)| Rule {
            forbid,
            principal,
            action,
            repo,
            run,
        })
}

fn policies(rules: &[Rule]) -> Policies {
    let source: String = rules.iter().map(Rule::source).collect();
    Policies::from_files(BTreeMap::from([("rules.cedar".to_owned(), source)])).unwrap()
}

/// Every request the test's names can make, by index: principal, action, repo, run.
fn every_request() -> impl Iterator<Item = (usize, usize, usize, usize)> {
    (0..PRINCIPALS.len()).flat_map(|p| {
        (0..ACTIONS.len()).flat_map(move |a| {
            (0..REPOS.len()).flat_map(move |r| (0..RUNS.len()).map(move |run| (p, a, r, run)))
        })
    })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    /// Allowed exactly when some permit matches and no forbid does.
    #[test]
    fn default_deny_and_forbid_wins(rules in proptest::collection::vec(rule(), 0..8)) {
        let set = policies(&rules);
        for (p, a, r, run) in every_request() {
            let outcome = set.check(&check(PRINCIPALS[p], ACTIONS[a], REPOS[r], RUNS[run]));
            let permitted = rules.iter().any(|x| !x.forbid && x.matches(p, a, r, run));
            let forbidden = rules.iter().any(|x| x.forbid && x.matches(p, a, r, run));
            prop_assert_eq!(outcome.allow, permitted && !forbidden, "{:?}", outcome.reasons);
            prop_assert!(!outcome.reasons.is_empty());
            if forbidden {
                prop_assert!(outcome.reasons.iter().all(|x| x.starts_with("forbid ")));
            }
        }
    }

    /// A forbid request only narrows: nothing denied before is allowed after.
    #[test]
    fn a_forbid_only_narrows(rules in proptest::collection::vec(rule(), 0..8), extra in rule()) {
        let before = policies(&rules);
        let mut after = policies(&rules);
        let forbid = Rule { forbid: true, ..extra };
        after.add_forbid(&forbid.source()).unwrap();
        prop_assert_ne!(before.version(), after.version());
        for (p, a, r, run) in every_request() {
            let request = check(PRINCIPALS[p], ACTIONS[a], REPOS[r], RUNS[run]);
            let now = after.check(&request).allow;
            prop_assert!(!now || before.check(&request).allow);
            prop_assert!(!(now && forbid.matches(p, a, r, run)));
        }
    }

    /// Requests the schema doesn't allow are denied, never an error or a panic.
    #[test]
    fn denies_requests_outside_the_schema(
        principal in "\\PC{0,12}",
        action in "\\PC{0,12}",
        id in "\\PC{0,12}",
        kind in prop_oneof![Just(ResourceKind::Repo), Just(ResourceKind::Branch), Just(ResourceKind::PullRequest)],
    ) {
        let set = policies(&[Rule { forbid: false, principal: None, action: None, repo: None, run: None }]);
        let repo = (kind != ResourceKind::Repo).then(|| "o/r1".to_owned());
        let request = Check {
            run: "r1".into(),
            pr: None,
            principal,
            action: action.clone(),
            resource: Resource { kind, id, repo },
        };
        let outcome = set.check(&request);
        let fits = ACTIONS.contains(&action.as_str()) && kind_for(&action) == kind;
        prop_assert_eq!(outcome.allow, fits);
    }
}

#[test]
fn the_schema_and_example_policies_validate() {
    let schema = schema();
    let mut actions: Vec<String> = schema
        .actions()
        .map(|a| a.id().unescaped().to_owned())
        .collect();
    actions.sort();
    let mut expected = ACTIONS.map(str::to_owned).to_vec();
    expected.sort();
    assert_eq!(actions, expected);

    let examples = Policies::load(std::path::Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/policies.example"
    )))
    .unwrap();
    let result = Validator::new(schema).validate(examples.set(), ValidationMode::Strict);
    assert!(result.validation_passed());
    assert!(
        examples
            .check(&check("a", "push", "example/fork", "r1"))
            .allow
    );
    let merge = examples.check(&check("a", "merge", "example/fork", "r1"));
    assert!(!merge.allow);
    assert_eq!(
        merge.reasons,
        ["forbid base.cedar#3: merging needs the owner"]
    );
    let mut main = check("a", "push", "example/fork", "r1");
    main.resource.id = "main".into();
    let main = examples.check(&main);
    assert!(!main.allow);
    assert_eq!(main.reasons, ["forbid base.cedar#2: main is the owner's"]);
    let token = examples.check(&check("build", "credentials", "example/fork", "r1"));
    assert!(token.allow);
    assert_eq!(
        token.reasons,
        ["permit base.cedar#4: sessions work in the fork"]
    );
    assert!(
        !examples
            .check(&check("build", "credentials", "example/other", "r1"))
            .allow
    );
}

#[test]
fn the_validator_refuses_policies_outside_the_schema() {
    let bad = [
        "permit (principal == Loop::Owner::\"x\", action, resource);",
        "permit (principal, action == Loop::Action::\"delete_repo\", resource);",
        "permit (principal, action, resource is Loop::Ticket);",
        "permit (principal, action, resource) when { context.ticket == \"x\" };",
        "permit (principal, action, resource) when { principal.name == \"x\" };",
    ];
    for source in bad {
        let set: PolicySet = source.parse().unwrap();
        let result = Validator::new(schema()).validate(&set, ValidationMode::Strict);
        assert!(!result.validation_passed(), "validated: {source}");
        let files = BTreeMap::from([("bad.cedar".to_owned(), source.to_owned())]);
        assert!(Policies::from_files(files).is_err(), "loaded: {source}");
    }
}

#[test]
fn a_policy_that_errors_denies() {
    let source = "permit (principal, action, resource);\n\
                  forbid (principal, action, resource) when { 9223372036854775807 + 1 > 0 };";
    let set =
        Policies::from_files(BTreeMap::from([("p.cedar".to_owned(), source.to_owned())])).unwrap();
    let outcome = set.check(&check("a", "push", "o/r1", "r1"));
    assert!(!outcome.allow);
    assert!(
        outcome.reasons[0].starts_with("policy error, so denied"),
        "{:?}",
        outcome.reasons
    );
}

#[test]
fn add_forbid_refuses_all_but_one_forbid() {
    let mut set = policies(&[]);
    let version = set.version().to_owned();
    for source in [
        "permit (principal, action, resource);",
        "forbid (principal == ?principal, action, resource);",
        "forbid (principal, action, resource); forbid (principal, action, resource);",
        "forbid (principal, action == Loop::Action::\"nope\", resource);",
        "forbid (principal, action == Loop::Action::\"push\", resource is Loop::Repo);",
        "forbid (principal, action, resource) when { context.run_id == \"r\u{202e}1\" };",
        "not cedar",
    ] {
        assert!(set.add_forbid(source).is_err(), "added: {source}");
        assert_eq!(set.version(), version);
    }
    let added = set
        .add_forbid("forbid (principal, action, resource);")
        .unwrap();
    assert_eq!(
        set.add_forbid("forbid (principal, action, resource);")
            .unwrap(),
        added
    );
}

#[test]
fn add_forbid_stops_at_the_file_limit() {
    let files = (0..MAX_POLICY_FILES).map(|i| (format!("f{i}.cedar"), String::new()));
    let mut set = Policies::from_files(files.collect()).unwrap();
    let err = set
        .add_forbid("forbid (principal, action, resource);")
        .unwrap_err();
    assert!(err.contains("holds 1000 files"), "{err}");
}

#[test]
fn the_folder_holds_only_so_much_policy() {
    // A comment as big as fits with ten bytes to spare: room for no forbid.
    let big = format!("// {}\n", "x".repeat(MAX_POLICY_BYTES - 14));
    let comment = "// a little more\n".to_owned();
    let mut set = Policies::from_files([("big.cedar".to_owned(), big.clone())].into()).unwrap();
    let err = set
        .add_forbid("forbid (principal, action, resource);")
        .unwrap_err();
    assert!(err.contains("would pass"), "{err}");
    // Measured before it's parsed: text too big for the folder is refused as that, not as Cedar.
    let err = set.add_forbid("forbid (principal").unwrap_err();
    assert!(err.contains("would pass"), "{err}");
    let over = [
        ("big.cedar".to_owned(), big),
        ("more.cedar".to_owned(), comment),
    ];
    let err = Policies::from_files(over.into()).err().unwrap();
    assert!(err.contains("in all"), "{err}");
}

#[test]
fn a_decision_gives_only_so_many_reasons() {
    let long = "y".repeat(10_000);
    let files = (0..MAX_REASONS + 5).map(|i| {
        let text = format!(
            "@reason(\"{long}\") forbid (principal, action, resource) when {{ context.run_id == \"r1\" }};"
        );
        (format!("f{i}.cedar"), text)
    });
    let set = Policies::from_files(files.collect()).unwrap();
    let outcome = set.check(&check("a", "push", "o/r", "r1"));
    assert!(!outcome.allow);
    assert_eq!(outcome.reasons.len(), MAX_REASONS + 1);
    assert_eq!(outcome.reasons[MAX_REASONS], "and 5 more");
    assert!(outcome.reasons.iter().all(|r| r.chars().count() <= 501));
}

/// The densest forbids that fit the folder's cap, and one more, stay under the unit's
/// `MemoryMax=256M`. It reads the process's peak memory, so it runs alone and in release:
/// `cargo test --release --test decisions -- --ignored`.
#[test]
#[ignore = "measures peak memory; run alone in release"]
fn a_full_folder_of_dense_forbids_fits_the_units_memory() {
    fn tree(n: usize) -> String {
        if n == 1 {
            "1 + 1 == 2".into()
        } else {
            format!("({} && {})", tree(n / 2), tree(n - n / 2))
        }
    }
    fn dense(i: usize) -> String {
        format!(
            "forbid (principal, action, resource) when {{ {} }}; // {i}\n",
            tree(4000)
        )
    }
    let one = dense(0).len();
    let count = MAX_POLICY_BYTES / one - 1;
    let files = (0..count).map(|i| (format!("f{i}.cedar"), dense(i)));
    let mut set = Policies::from_files(files.collect()).unwrap();
    set.add_forbid(&dense(count)).unwrap();
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let peak_kib: u64 = status
        .lines()
        .find_map(|l| l.strip_prefix("VmHWM:"))
        .and_then(|v| v.split_whitespace().next())
        .and_then(|v| v.parse().ok())
        .unwrap();
    assert!(peak_kib < 200 * 1024, "peak {peak_kib} KiB");
}
