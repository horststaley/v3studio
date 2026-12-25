//! Cedar policies: loaded from a folder, checked against the loop's schema, and decided on.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::str::FromStr;

use cedar_policy::{
    Authorizer, Context, Decision, Effect, Entities, Entity, EntityId, EntityTypeName, EntityUid,
    Policy, PolicyId, PolicySet, Request, Schema, ValidationMode, Validator,
};

use sha2::{Digest, Sha256};

use crate::digest::sha256_hex;
use crate::request::{Check, Resource, ResourceKind, clip};

pub(crate) const SCHEMA: &str = include_str!("../schema/loop.cedarschema");

/// Deepest expression a forbid request's policy may have.
const MAX_POLICY_DEPTH: usize = 32;
/// Most policy files the folder may hold before a forbid request is refused.
pub const MAX_POLICY_FILES: usize = 1000;
/// Most policy text the folder may hold in all. Each forbid builds a whole new set beside the
/// old one, and Cedar's parsed form is far bigger than its source: 1 MiB of the densest
/// expressions peaks near 150 MiB while a forbid is added, under the unit's `MemoryMax=256M`,
/// where 2 MiB passes it. So this bounds the time and memory one forbid takes, and at start.
pub const MAX_POLICY_BYTES: usize = 1024 * 1024;
/// Largest policy file the folder may hold: no more than the whole folder may.
const MAX_POLICY_FILE: u64 = MAX_POLICY_BYTES as u64;

/// Takes an exclusive lock on the policy folder, held as long as the returned file is open, so
/// no second warden loads the same folder and keeps deciding by a set the first one has narrowed.
pub fn lock_folder(dir: &Path) -> Result<File, String> {
    let at = |e: &dyn std::fmt::Display| format!("{}: {e}", dir.display());
    let folder = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(dir)
        .map_err(|e| at(&e))?;
    // The lock lasts as long as `folder`.
    if folder.try_lock().is_err() {
        return Err(at(&"another warden uses this policy folder"));
    }
    Ok(folder)
}

fn total_bytes(files: &BTreeMap<String, String>) -> usize {
    files.values().map(String::len).sum()
}

fn too_big(dir: &Path) -> String {
    format!(
        "{}: its policy files hold more than {MAX_POLICY_BYTES} bytes in all",
        dir.display()
    )
}

pub fn schema() -> Schema {
    let (schema, _warnings) =
        Schema::from_cedarschema_str(SCHEMA).expect("the built-in schema parses");
    schema
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    pub allow: bool,
    pub reasons: Vec<String>,
}

impl Outcome {
    fn deny(reason: impl Into<String>) -> Self {
        Outcome {
            allow: false,
            reasons: vec![reason.into()],
        }
    }
}

pub struct Policies {
    dir: Option<PathBuf>,
    schema: Schema,
    files: BTreeMap<String, String>,
    set: PolicySet,
    version: String,
}

impl Policies {
    /// Loads every `*.cedar` file in `dir`. Any file that fails to parse or validate stops the load.
    pub fn load(dir: &Path) -> Result<Self, String> {
        let mut files = BTreeMap::new();
        let mut total = 0;
        let entries = fs::read_dir(dir).map_err(|e| format!("reading {}: {e}", dir.display()))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("reading {}: {e}", dir.display()))?;
            let name = entry.file_name();
            let bytes = name.as_bytes();
            if bytes.starts_with(b".") || !bytes.ends_with(b".cedar") {
                continue;
            }
            let name = name
                .into_string()
                .map_err(|n| format!("{}: file name {n:?} is not UTF-8", dir.display()))?;
            let path = entry.path();
            let meta =
                fs::symlink_metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?;
            if !meta.file_type().is_file() {
                return Err(format!("{}: not a regular file", path.display()));
            }
            let text = read_no_follow(&path)?;
            total += text.len();
            if total > MAX_POLICY_BYTES {
                return Err(too_big(dir));
            }
            files.insert(name, text);
        }
        let mut policies = Self::from_files(files)?;
        policies.dir = Some(dir.to_path_buf());
        Ok(policies)
    }

    /// Builds a policy set from named Cedar sources, kept in memory only.
    pub fn from_files(files: BTreeMap<String, String>) -> Result<Self, String> {
        if total_bytes(&files) > MAX_POLICY_BYTES {
            return Err(too_big(Path::new("policies")));
        }
        let schema = schema();
        let set = build_set(&schema, &files)?;
        let version = version_of(&files);
        Ok(Policies {
            dir: None,
            schema,
            files,
            set,
            version,
        })
    }

    /// The forbids the warden saved itself, by policy id, with each one's source digest: files
    /// named as `prepare_forbid` names them that hold exactly one forbid.
    pub fn saved_forbids(&self) -> Vec<(String, String)> {
        self.saved(Effect::Forbid)
    }

    /// The permits the warden saved itself, as `saved_forbids` finds forbids.
    pub fn saved_permits(&self) -> Vec<(String, String)> {
        self.saved(Effect::Permit)
    }

    fn saved(&self, effect: Effect) -> Vec<(String, String)> {
        self.files
            .iter()
            .filter(|(name, text)| {
                saved_effect(name) == Some(effect)
                    && Policy::parse(None, text.as_str()).is_ok_and(|p| p.effect() == effect)
            })
            .map(|(name, text)| (format!("{name}#0"), sha256_hex(text.as_bytes())))
            .collect()
    }

    /// Takes a saved policy, by its id, out of force and out of the folder.
    pub fn remove_saved(&mut self, id: &str) -> Result<(), String> {
        let name = id.strip_suffix("#0").unwrap_or(id);
        if saved_effect(name).is_none() || !self.files.contains_key(name) {
            return Err(format!("{id} is no policy the warden saved"));
        }
        let mut files = self.files.clone();
        files.remove(name);
        let set = build_set(&self.schema, &files)?;
        if let Some(dir) = &self.dir {
            let path = dir.join(name);
            fs::remove_file(&path)
                .and_then(|()| File::open(dir)?.sync_all())
                .map_err(|e| format!("removing {}: {e}", path.display()))?;
        }
        self.version = version_of(&files);
        self.files = files;
        self.set = set;
        Ok(())
    }

    /// The policy files' names, in order.
    pub fn file_names(&self) -> Vec<String> {
        self.files.keys().cloned().collect()
    }

    pub fn version(&self) -> &str {
        &self.version
    }

    pub fn set(&self) -> &PolicySet {
        &self.set
    }

    /// Default deny, forbid wins, and any policy error denies.
    pub fn check(&self, check: &Check) -> Outcome {
        let (request, entities) = match build_request(&self.schema, check) {
            Ok(built) => built,
            Err(why) => return Outcome::deny(why),
        };
        decide(&self.set, &request, &entities)
    }

    /// Whether policy lets the run's workflow merge `pr`, its id `owner/repo#n`, in `repo`, given
    /// whether the owner answered a merge question for it. Cedar decides by the same rules as
    /// `check`; this says too whether a forbid, rather than no permit, denied it.
    pub fn merge(
        &self,
        principal: &str,
        run: &str,
        repo: &str,
        pr: &str,
        owner_answered: bool,
    ) -> MergePolicy {
        let check = Check {
            run: run.to_owned(),
            pr: Some(pr.to_owned()),
            principal: principal.to_owned(),
            action: "merge".to_owned(),
            resource: Resource {
                kind: ResourceKind::PullRequest,
                id: pr.to_owned(),
                repo: Some(repo.to_owned()),
            },
        };
        let (request, entities) = match build_request_with(&self.schema, &check, owner_answered) {
            Ok(built) => built,
            Err(why) => return MergePolicy::Errored(vec![why]),
        };
        let response = Authorizer::new().is_authorized(&request, &self.set, &entities);
        let diagnostics = response.diagnostics();
        let errors: Vec<String> = diagnostics
            .errors()
            .map(|e| format!("policy error, so denied: {e}"))
            .collect();
        if !errors.is_empty() {
            return MergePolicy::Errored(bound(errors));
        }
        let reasons = bound(
            diagnostics
                .reason()
                .map(|id| describe(&self.set, id))
                .collect(),
        );
        match response.decision() {
            Decision::Allow => MergePolicy::Permitted(reasons),
            Decision::Deny if reasons.is_empty() => MergePolicy::NoPermit,
            Decision::Deny => MergePolicy::Forbidden(reasons),
        }
    }

    /// Adds one forbid, given as Cedar source, and saves it to the folder. Returns its policy id.
    /// Leaves everything unchanged on any error.
    pub fn add_forbid(&mut self, source: &str) -> Result<String, String> {
        let pending = self.prepare_forbid(source)?;
        self.save(&pending)?;
        let id = pending.id.clone();
        self.commit(pending);
        Ok(id)
    }

    /// Checks a forbid, given as Cedar source, and builds the policy set it would make. Nothing
    /// changes until `save` and `commit`.
    pub fn prepare_forbid(&self, source: &str) -> Result<PendingPolicy, String> {
        self.prepare(source, Effect::Forbid)
    }

    /// Checks a permit, given as Cedar source, as `prepare_forbid` checks a forbid.
    pub fn prepare_permit(&self, source: &str) -> Result<PendingPolicy, String> {
        self.prepare(source, Effect::Permit)
    }

    /// Checks one policy of `effect`, given as Cedar source, and builds the policy set it would
    /// make: exactly one static policy, which the validator passes in strict mode without a
    /// warning, within the folder's limits.
    fn prepare(&self, source: &str, effect: Effect) -> Result<PendingPolicy, String> {
        let prefix = match effect {
            Effect::Forbid => "forbid",
            Effect::Permit => "permit",
        };
        let name = format!("{prefix}-{}.cedar", &sha256_hex(source.as_bytes())[..32]);
        let id = format!("{name}#0");
        match self.files.get(&name) {
            Some(existing) if existing == source => {
                return Ok(PendingPolicy {
                    id,
                    version: self.version.clone(),
                    change: None,
                });
            }
            // Someone edited the file; replacing it could take back what their edit forbids.
            Some(_) => return Err(format!("{name} exists with other contents; leaving it be")),
            None => {}
        }
        // Before parsing: parsing alone takes memory in proportion to the text.
        if total_bytes(&self.files) + source.len() > MAX_POLICY_BYTES {
            return Err(format!(
                "the policy folder would pass {MAX_POLICY_BYTES} bytes; fold some policies together"
            ));
        }
        let policy = Policy::parse_with_depth_limit(None, source, MAX_POLICY_DEPTH)
            .map_err(|e| format!("not one Cedar policy: {}", clip(&e.to_string(), MAX_REASON)))?;
        if policy.effect() != effect {
            return Err(format!("a {prefix} request takes a {prefix} policy only"));
        }
        let alone = PolicySet::from_policies([policy]).map_err(|e| e.to_string())?;
        let result = Validator::new(self.schema.clone()).validate(&alone, ValidationMode::Strict);
        if let Some(warning) = result.validation_warnings().next() {
            return Err(clip(
                &format!("refused, as the validator warns: {warning}"),
                MAX_REASON,
            ));
        }
        if self.files.len() >= MAX_POLICY_FILES {
            return Err(format!(
                "the policy folder holds {MAX_POLICY_FILES} files already; fold some policies together"
            ));
        }
        let mut files = self.files.clone();
        files.insert(name.clone(), source.to_owned());
        let set = build_set(&self.schema, &files)?;
        Ok(PendingPolicy {
            id,
            version: version_of(&files),
            change: Some(Change {
                name,
                source: source.to_owned(),
                files,
                set,
            }),
        })
    }

    /// Saves a prepared policy's file to the folder. It isn't in force until `commit`.
    pub fn save(&self, pending: &PendingPolicy) -> Result<(), String> {
        match (&self.dir, &pending.change) {
            (Some(dir), Some(change)) => write_new_file(dir, &change.name, &change.source),
            _ => Ok(()),
        }
    }

    /// Removes a saved policy's file again, for one that won't be committed.
    pub fn unsave(&self, pending: &PendingPolicy) -> Result<(), String> {
        match (&self.dir, &pending.change) {
            (Some(dir), Some(change)) => {
                let path = dir.join(&change.name);
                fs::remove_file(&path)
                    .and_then(|()| File::open(dir)?.sync_all())
                    .map_err(|e| format!("removing {}: {e}", path.display()))
            }
            _ => Ok(()),
        }
    }

    /// Puts a prepared policy in force.
    pub fn commit(&mut self, pending: PendingPolicy) {
        if let Some(change) = pending.change {
            self.version = pending.version;
            self.files = change.files;
            self.set = change.set;
        }
    }
}

/// A policy that passed every check, with the policy set it makes.
pub struct PendingPolicy {
    pub id: String,
    /// The policy version once it's in force.
    pub version: String,
    /// None when the same policy is in force already.
    change: Option<Change>,
}

struct Change {
    name: String,
    source: String,
    files: BTreeMap<String, String>,
    set: PolicySet,
}

/// What policy says of a merge: a permit allows it, a forbid denies it, neither matches it, or a
/// policy errored, which denies it as a forbid would.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergePolicy {
    Permitted(Vec<String>),
    Forbidden(Vec<String>),
    NoPermit,
    Errored(Vec<String>),
}

/// The decision for one request, under Cedar's rules plus one of ours: an erroring policy denies.
pub(crate) fn decide(set: &PolicySet, request: &Request, entities: &Entities) -> Outcome {
    let response = Authorizer::new().is_authorized(request, set, entities);
    let diagnostics = response.diagnostics();
    let errors: Vec<String> = diagnostics
        .errors()
        .map(|e| format!("policy error, so denied: {e}"))
        .collect();
    if !errors.is_empty() {
        return Outcome {
            allow: false,
            reasons: bound(errors),
        };
    }
    let reasons = bound(diagnostics.reason().map(|id| describe(set, id)).collect());
    match response.decision() {
        Decision::Allow => Outcome {
            allow: true,
            reasons,
        },
        Decision::Deny if reasons.is_empty() => Outcome::deny("no permit allows it"),
        Decision::Deny => Outcome {
            allow: false,
            reasons,
        },
    }
}

/// Most characters one reason or error message keeps.
pub(crate) const MAX_REASON: usize = 500;

/// Most reasons one decision gives, so its record and reply stay small however many policies
/// match.
pub const MAX_REASONS: usize = 20;

/// Keeps the first `MAX_REASONS` reasons, each clipped, and says how many more there were.
fn bound(mut reasons: Vec<String>) -> Vec<String> {
    let more = reasons.len().saturating_sub(MAX_REASONS);
    reasons.truncate(MAX_REASONS);
    for reason in &mut reasons {
        *reason = clip(reason, MAX_REASON);
    }
    if more > 0 {
        reasons.push(format!("and {more} more"));
    }
    reasons
}

fn describe(set: &PolicySet, id: &PolicyId) -> String {
    let effect = match set.policy(id).map(Policy::effect) {
        Some(Effect::Permit) => "permit",
        Some(Effect::Forbid) => "forbid",
        None => "policy",
    };
    match set.annotation(id, "reason") {
        Some(reason) => format!("{effect} {id}: {reason}"),
        None => format!("{effect} {id}"),
    }
}

fn build_set(schema: &Schema, files: &BTreeMap<String, String>) -> Result<PolicySet, String> {
    let mut set = PolicySet::new();
    for (name, text) in files {
        let parsed = PolicySet::from_str(text)
            .map_err(|e| format!("{name}: {}", clip(&e.to_string(), MAX_REASON)))?;
        if parsed.templates().next().is_some() {
            return Err(format!("{name}: templates aren't supported"));
        }
        let mut numbered: Vec<(usize, &Policy)> = parsed
            .policies()
            .map(|p| {
                let n = p
                    .id()
                    .to_string()
                    .trim_start_matches("policy")
                    .parse()
                    .unwrap_or(usize::MAX);
                (n, p)
            })
            .collect();
        numbered.sort_by_key(|(n, _)| *n);
        for (i, (_, policy)) in numbered.into_iter().enumerate() {
            let id = PolicyId::new(format!("{name}#{i}"));
            set.add(policy.new_id(id))
                .map_err(|e| format!("{name}: {e}"))?;
        }
    }
    let result = Validator::new(schema.clone()).validate(&set, ValidationMode::Strict);
    if !result.validation_passed() {
        let errors: Vec<String> = result.validation_errors().map(|e| e.to_string()).collect();
        return Err(clip(
            &format!("policies fail validation: {}", errors.join("; ")),
            MAX_REASON,
        ));
    }
    Ok(set)
}

/// The effect of a file `prepare` names: `forbid-` or `permit-`, then 32 hex digits.
fn saved_effect(name: &str) -> Option<Effect> {
    let (effect, rest) = if let Some(rest) = name.strip_prefix("forbid-") {
        (Effect::Forbid, rest)
    } else {
        (Effect::Permit, name.strip_prefix("permit-")?)
    };
    let hex = rest.strip_suffix(".cedar")?;
    (hex.len() == 32 && hex.bytes().all(|b| b.is_ascii_hexdigit())).then_some(effect)
}

fn version_of(files: &BTreeMap<String, String>) -> String {
    let mut hasher = Sha256::new();
    for (name, text) in files {
        for part in [name.as_bytes(), text.as_bytes()] {
            hasher.update((part.len() as u64).to_be_bytes());
            hasher.update(part);
        }
    }
    format!("{:x}", hasher.finalize())
}

fn type_name(name: &str) -> EntityTypeName {
    EntityTypeName::from_str(name).expect("a schema type name parses")
}

fn uid(kind: &str, id: &str) -> EntityUid {
    EntityUid::from_type_name_and_id(type_name(kind), EntityId::new(id))
}

fn build_request(schema: &Schema, check: &Check) -> Result<(Request, Entities), String> {
    // A check can't say the owner answered; only the gate reads that, from V3 Studio.
    build_request_with(schema, check, false)
}

fn build_request_with(
    schema: &Schema,
    check: &Check,
    owner_answered: bool,
) -> Result<(Request, Entities), String> {
    let principal = uid("Loop::Agent", &check.principal);
    let action = uid("Loop::Action", &check.action);
    let resource = &check.resource;
    let mut entities = vec![Entity::new_no_attrs(principal.clone(), HashSet::new())];
    let resource_uid = match resource.kind {
        ResourceKind::Repo => uid("Loop::Repo", &resource.id),
        ResourceKind::Branch => uid("Loop::Branch", &resource.id),
        ResourceKind::PullRequest => uid("Loop::PullRequest", &resource.id),
    };
    let mut parents = HashSet::new();
    if let Some(repo) = &resource.repo {
        let repo = uid("Loop::Repo", repo);
        entities.push(Entity::new_no_attrs(repo.clone(), HashSet::new()));
        parents.insert(repo);
    }
    entities.push(Entity::new_no_attrs(resource_uid.clone(), parents));
    let entities = Entities::from_entities(entities, Some(schema))
        .map_err(|e| format!("bad entities: {}", clip(&e.to_string(), MAX_REASON)))?;
    let context = if check.action == "merge" {
        serde_json::json!({ "run_id": check.run, "owner_answered": owner_answered })
    } else {
        serde_json::json!({ "run_id": check.run })
    };
    let context = Context::from_json_value(context, Some((schema, &action)))
        .map_err(|e| format!("bad context: {}", clip(&e.to_string(), MAX_REASON)))?;
    let request =
        Request::new(principal, action, resource_uid, context, Some(schema)).map_err(|e| {
            format!(
                "not a request the schema allows: {}",
                clip(&e.to_string(), MAX_REASON)
            )
        })?;
    Ok((request, entities))
}

fn read_no_follow(path: &Path) -> Result<String, String> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let mut text = String::new();
    file.take(MAX_POLICY_FILE + 1)
        .read_to_string(&mut text)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    if text.len() as u64 > MAX_POLICY_FILE {
        return Err(format!(
            "{}: larger than {MAX_POLICY_FILE} bytes",
            path.display()
        ));
    }
    Ok(text)
}

/// Writes `name` in `dir` whole or not at all: a temporary file, synced, then linked in.
fn write_new_file(dir: &Path, name: &str, text: &str) -> Result<(), String> {
    let temp = dir.join(format!(".{name}.tmp"));
    let target = dir.join(name);
    // Only the warden writes this folder, so a temporary file here is one a crash left behind.
    let _ = fs::remove_file(&temp);
    let mut linked = false;
    let result = (|| -> std::io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        // A link, unlike a rename, never replaces a file already there.
        fs::hard_link(&temp, &target)?;
        linked = true;
        fs::remove_file(&temp)?;
        File::open(dir)?.sync_all()
    })();
    let Err(e) = result else { return Ok(()) };
    let saving = format!("saving {}: {e}", target.display());
    let _ = fs::remove_file(&temp);
    if !linked {
        return Err(saving);
    }
    if let Err(undo) = fs::remove_file(&target) {
        return Err(format!(
            "{saving}; and removing it again: {undo}, so the next start may find it saved without a record"
        ));
    }
    match File::open(dir).and_then(|d| d.sync_all()) {
        Ok(()) => Err(saving),
        Err(sync) => Err(format!(
            "{saving}; it was removed again, but syncing the folder failed too: {sync}"
        )),
    }
}
