//! The GitHub App: installation tokens for sessions (one repo, the fewest permissions, one
//! hour), and the gate's own reads and its `loop/gate` status, with a token of the gate's.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, MutexGuard, OnceLock};

use ring::rand::SystemRandom;
use ring::signature::{RSA_PKCS1_SHA256, RsaKeyPair};
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{PrivatePkcs1KeyDer, PrivatePkcs8KeyDer};
use serde_json::{Value, json};

use crate::config::GATE_CONTEXT;
use crate::http::{self, Base};
use crate::project::AppOnRepo;
use crate::pulls::{
    CheckResult, MAX_SUITES, PAGE, PullRequest, Pulls, Required, encode_branch, parse_check_runs,
    parse_pull, parse_required, parse_statuses, suite_count,
};
use crate::request::{PrRef, clip, is_commit_id};
use crate::secret::{Secret, wipe};
use crate::studio::quotes;

/// A permission and its level, as GitHub names them.
pub type Permissions = &'static [(&'static str, &'static str)];

/// What a builder's token may do, and nothing more:
/// - `contents: write` pushes the session's branch (and reads the code);
/// - `pull_requests: write` opens its PR and answers review comments there;
/// - `checks: read` and `actions: read` read its PR's CI results and logs, to fix a failure.
///
/// GitHub adds `metadata: read` to every token. Left out: `workflows` (so no push can change
/// CI), `administration`, `issues`, `statuses: write`, `secrets` and the rest.
pub const BUILDER: Permissions = &[
    ("actions", "read"),
    ("checks", "read"),
    ("contents", "write"),
    ("pull_requests", "write"),
];

/// A builder's in a project the config's `builders_change_ci` names: `BUILDER` and
/// `workflows: write`, so its pushes may change the repo's CI files.
pub const BUILDER_CHANGING_CI: Permissions = &[
    ("actions", "read"),
    ("checks", "read"),
    ("contents", "write"),
    ("pull_requests", "write"),
    ("workflows", "write"),
];

/// A reviewer's: it reads the code, the PR and its checks, and writes nothing. Its verdict goes
/// to V3 Studio as the step's result, never to GitHub.
pub const REVIEWER: Permissions = &[
    ("checks", "read"),
    ("contents", "read"),
    ("pull_requests", "read"),
];

/// A dispatcher's: it reads the code to judge a ticket, and writes nothing.
pub const DISPATCH: Permissions = &[("contents", "read")];

/// A project dispatcher's, for ordinary `git` and `gh` on its own repo:
/// - `contents: write` and `pull_requests: write` push branches, and open, update and comment on
///   PRs, as a builder's do;
/// - `actions: write` reads CI logs and reruns jobs, which GitHub grants no other way;
/// - `checks: read` and `issues: read` read CI results and issues.
///
/// What keeps it from merging is GitHub's rule on the base branch, which this App can't update.
pub const DISPATCHER: Permissions = &[
    ("actions", "write"),
    ("checks", "read"),
    ("contents", "write"),
    ("issues", "read"),
    ("pull_requests", "write"),
];

/// Each role a workflow step may have, and its token's permissions. A role not named here, or
/// no role, gets no token.
pub const ROLES: &[(&str, Permissions)] = &[
    ("builder", BUILDER),
    ("dispatch", DISPATCH),
    ("dispatcher", DISPATCHER),
    ("reviewer", REVIEWER),
];

/// The permissions of `role`'s token, if the warden mints one for it; `changes_ci` if the step's
/// project is one whose builders may change CI files, which no other role's token heeds.
pub fn permissions_for(role: &str, changes_ci: bool) -> Option<Permissions> {
    if role == "builder" && changes_ci {
        return Some(BUILDER_CHANGING_CI);
    }
    ROLES
        .iter()
        .find(|(name, _)| *name == role)
        .map(|(_, permissions)| *permissions)
}

/// What the gate's own token may do: read a PR, read check runs, and read and write commit
/// statuses, for the `loop/gate` it posts. Never handed to anyone.
pub const GATE_PERMISSIONS: &[(&str, &str)] = &[
    ("checks", "read"),
    ("pull_requests", "read"),
    ("statuses", "write"),
];

/// All that a project's agents and the gate ask of the App's installation on its repo, by name.
pub fn setup_permissions(changes_ci: bool) -> BTreeMap<&'static str, &'static str> {
    let mut wanted = BTreeMap::new();
    let builders = if changes_ci {
        BUILDER_CHANGING_CI
    } else {
        BUILDER
    };
    let roles = ROLES.iter().map(|(_, permissions)| *permissions);
    for (name, level) in roles.chain([builders, GATE_PERMISSIONS]).flatten() {
        let level_now = wanted.entry(*name).or_insert(*level);
        if *level == "write" {
            *level_now = level;
        }
    }
    wanted
}

/// How long before it expires the gate stops using a token and mints another.
const GATE_TOKEN_MARGIN: u64 = 10 * 60;

/// The one permission GitHub grants whether asked or not.
const IMPLIED: (&str, &str) = ("metadata", "read");

/// An installation token lasts an hour; allow a few minutes of clock difference with GitHub.
pub const MAX_LIFETIME: u64 = 3600 + 300;

/// `owner/name`, as GitHub allows them. Compared without case, as GitHub does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoName {
    pub owner: String,
    pub name: String,
}

impl RepoName {
    pub fn parse(text: &str) -> Result<Self, String> {
        let bad = || format!("{text:?} isn't a GitHub repo as owner/name");
        let (owner, name) = text.split_once('/').ok_or_else(bad)?;
        let owner_ok = (1..=39).contains(&owner.len())
            && owner
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-');
        let name_ok = (1..=100).contains(&name.len())
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
            && name != "."
            && name != "..";
        if owner_ok && name_ok {
            Ok(RepoName {
                owner: owner.to_owned(),
                name: name.to_owned(),
            })
        } else {
            Err(bad())
        }
    }

    pub fn full(&self) -> String {
        format!("{}/{}", self.owner, self.name)
    }

    pub fn same(&self, other: &RepoName) -> bool {
        self.owner.eq_ignore_ascii_case(&other.owner) && self.name.eq_ignore_ascii_case(&other.name)
    }
}

/// A token GitHub minted, checked: for one repo, with the permissions asked, expiring within the
/// hour.
#[derive(Debug)]
pub struct Minted {
    pub token: Secret,
    /// Unix seconds.
    pub expires_at: u64,
    pub permissions: BTreeMap<String, String>,
}

/// Mints and revokes installation tokens.
pub trait GitHub: Send + Sync {
    /// A token for `repo` alone, with exactly `permissions`, or why not. Never returns a token
    /// wider than that: one GitHub answers wider is revoked first.
    fn mint(&self, repo: &RepoName, permissions: Permissions, now: u64) -> Result<Minted, String>;
    /// Takes back a token minted here, as when its grant couldn't be recorded.
    fn revoke(&self, token: &Secret) -> Result<(), String>;
}

/// GitHub's REST API, as one App.
pub struct HttpGitHub {
    api: Base,
    client_id: String,
    /// Installation ids by account, lowercased.
    installations: BTreeMap<String, u64>,
    key: RsaKeyPair,
    agent: ureq::Agent,
    /// The gate's tokens, by lowercased repo, with when each expires.
    gate_tokens: Mutex<HashMap<String, (Secret, u64)>>,
    /// The App's own id, read once.
    app_id: OnceLock<u64>,
}

impl HttpGitHub {
    /// `key_pem` is the App's private key, PKCS#1 as GitHub hands it out, or PKCS#8.
    pub fn new(
        api: Base,
        client_id: String,
        installations: BTreeMap<String, u64>,
        key_pem: &Secret,
    ) -> Result<Self, String> {
        let key = parse_key(key_pem.expose())?;
        let agent = http::agent(&api);
        Ok(HttpGitHub {
            api,
            client_id,
            installations: installations
                .into_iter()
                .map(|(owner, id)| (owner.to_ascii_lowercase(), id))
                .collect(),
            key,
            agent,
            gate_tokens: Mutex::new(HashMap::new()),
            app_id: OnceLock::new(),
        })
    }

    /// The App's JWT: RS256, issued a minute back for clock difference, good for nine minutes
    /// (GitHub takes at most ten).
    fn jwt(&self, now: u64) -> Result<Secret, String> {
        let header = base64url(br#"{"alg":"RS256","typ":"JWT"}"#);
        let claims = json!({
            "iat": now.saturating_sub(60),
            "exp": now + 540,
            "iss": self.client_id,
        });
        let claims = base64url(claims.to_string().as_bytes());
        let signed = format!("{header}.{claims}");
        let mut signature = vec![0; self.key.public().modulus_len()];
        let signing = self.key.sign(
            &RSA_PKCS1_SHA256,
            &SystemRandom::new(),
            signed.as_bytes(),
            &mut signature,
        );
        // The signature and its encoding are the JWT's secret part: wiped once it's built.
        let mut encoded = base64url(&signature).into_bytes();
        wipe(&mut signature);
        let jwt = signing
            .map_err(|_| "signing the App's JWT failed".to_owned())
            .map(|()| {
                // Sized once, so no copy of the signature is left behind by a reallocation.
                let mut jwt = Vec::with_capacity(signed.len() + 1 + encoded.len());
                jwt.extend_from_slice(signed.as_bytes());
                jwt.push(b'.');
                jwt.extend_from_slice(&encoded);
                Secret::new(jwt)
            });
        wipe(&mut encoded);
        jwt
    }
}

impl GitHub for HttpGitHub {
    fn mint(&self, repo: &RepoName, permissions: Permissions, now: u64) -> Result<Minted, String> {
        self.mint_with(repo, permissions, now)
    }

    fn revoke(&self, token: &Secret) -> Result<(), String> {
        let auth = bearer(token)?;
        let answer = http::call(
            self.agent
                .delete(self.api.join("/installation/token"))
                .header("Accept", "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28")
                .header("Authorization", auth.expose_str().unwrap_or_default())
                .call(),
            "GitHub",
        )?;
        match answer.status {
            204 => Ok(()),
            status => Err(format!("GitHub answered the revoke with HTTP {status}")),
        }
    }
}

impl HttpGitHub {
    /// A token for `repo` alone with exactly `permissions`, checked as `mint` checks one.
    fn mint_with(
        &self,
        repo: &RepoName,
        permissions: &[(&str, &str)],
        now: u64,
    ) -> Result<Minted, String> {
        let installation = self
            .installations
            .get(&repo.owner.to_ascii_lowercase())
            .ok_or_else(|| format!("no App installation is configured for {}", repo.owner))?;
        let jwt = self.jwt(now)?;
        let auth = bearer(&jwt)?;
        let body = token_request_for(repo, permissions);
        let url = self
            .api
            .join(&format!("/app/installations/{installation}/access_tokens"));
        let answer = http::call(
            self.agent
                .post(&url)
                .header("Accept", "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28")
                .header("Authorization", auth.expose_str().unwrap_or_default())
                .header("Content-Type", "application/json")
                .send(body.to_string().as_bytes()),
            "GitHub",
        )?;
        if answer.status != 201 {
            // A refusal shouldn't carry a token, but one that does is revoked, not left live;
            // the App's JWT given back isn't a token, and isn't sent back to be revoked.
            let stray = stray_token(answer.body.expose()).filter(|token| *token != jwt);
            // GitHub's own words help, unless they echo the JWT it was sent or that token.
            let mut message = http::error_message(answer.body.expose());
            if jwt.appears_in(message.as_bytes())
                || stray
                    .as_ref()
                    .is_some_and(|token| token.appears_in(message.as_bytes()))
                || names_a_token(&message)
            {
                message = ": its message quoted a credential and is withheld".into();
            }
            drop(jwt);
            let mut why = format!("GitHub refused the token: HTTP {}{message}", answer.status);
            if answer.status == 422 && permissions.contains(&("workflows", "write")) {
                why.push_str(
                    "; a builder that may change CI needs the App to have GitHub's Workflows \
                     permission, which the owner grants on GitHub",
                );
            }
            return Err(match stray {
                None => why,
                Some(token) => match self.revoke(&token) {
                    Ok(()) => format!("{why}; a token in it was revoked"),
                    Err(e) => format!("{why}; revoking a token in it failed: {e}"),
                },
            });
        }
        let checked = check_token_for(answer.body.expose(), repo, permissions, now);
        // The App's own JWT handed back as the token, alone or inside it, would let the caller act
        // as the App: it is refused. The test is its signature, the one part no one could rebuild:
        // GitHub's tokens hold a JWT of their own whose header is the App's. The JWT itself isn't
        // sent back to be revoked; a token that holds it is another token, and is.
        let returned = match &checked {
            Ok(minted) => Some(minted.token.clone()),
            Err((_, Some(token))) => Some(token.clone()),
            Err((_, None)) => None,
        };
        let echoed = returned
            .as_ref()
            .is_some_and(|token| holds_signature(token.expose(), jwt.expose()));
        let other = returned.filter(|token| *token != jwt);
        drop(jwt);
        if echoed {
            let why = "GitHub's answer gave the App's JWT back as the token".to_owned();
            return Err(match other {
                None => why,
                Some(token) => match self.revoke(&token) {
                    Ok(()) => format!("{why}; the token was revoked"),
                    Err(e) => format!("{why}; revoking it failed too: {e}"),
                },
            });
        }
        match checked {
            Ok(minted) => Ok(minted),
            Err((why, Some(token))) => match self.revoke(&token) {
                Ok(()) => Err(format!("{why}; the token was revoked")),
                Err(e) => Err(format!("{why}; revoking it failed too: {e}")),
            },
            Err((why, None)) => Err(why),
        }
    }

    /// The gate's token for `repo`, minted with `GATE_PERMISSIONS` and kept until ten minutes
    /// before it expires. Gate requests take turns, so one at a time mints.
    fn gate_token(&self, repo: &RepoName) -> Result<Secret, String> {
        let now = crate::server::unix_now();
        let key = repo.full().to_ascii_lowercase();
        let mut tokens = lock(&self.gate_tokens);
        if let Some((token, expires_at)) = tokens.get(&key)
            && now + GATE_TOKEN_MARGIN < *expires_at
        {
            return Ok(token.clone());
        }
        let minted = self.mint_with(repo, GATE_PERMISSIONS, now)?;
        // One it wouldn't keep would be minted again for each call, past what a gate is charged.
        if now + GATE_TOKEN_MARGIN >= minted.expires_at {
            let why = "GitHub's token expires within ten minutes, too soon for a gate";
            return Err(match self.revoke(&minted.token) {
                Ok(()) => format!("{why}; the token was revoked"),
                Err(e) => format!("{why}; revoking it failed too: {e}"),
            });
        }
        tokens.insert(key, (minted.token.clone(), minted.expires_at));
        Ok(minted.token)
    }

    /// One call to `/repos/<repo><path>` with the gate's token: its status and its JSON body.
    fn repo_call(
        &self,
        repo: &str,
        path: &str,
        post: Option<&Value>,
    ) -> Result<(u16, Value), String> {
        let name = RepoName::parse(repo)?;
        let token = self.gate_token(&name)?;
        let auth = bearer(&token)?;
        let url = self.api.join(&format!("/repos/{}{path}", name.full()));
        let authorization = auth.expose_str().unwrap_or_default();
        let sent = match post {
            None => self
                .agent
                .get(&url)
                .header("Accept", "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28")
                .header("Authorization", authorization)
                .call(),
            Some(body) => self
                .agent
                .post(&url)
                .header("Accept", "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28")
                .header("Authorization", authorization)
                .header("Content-Type", "application/json")
                .send(body.to_string().as_bytes()),
        };
        let answer = http::call_within(sent, "GitHub", http::MAX_PAGE)?;
        // Its words go into reasons and the audit log, so one that quotes the token it was sent,
        // in its bytes or behind a `\u` escape, is refused and the token revoked.
        let parsed = match answer.body.expose() {
            [] => Ok(Value::Null),
            body => serde_json::from_slice(body),
        };
        let quoted = token.appears_in(answer.body.expose())
            || parsed
                .as_ref()
                .is_ok_and(|value| quotes(value, &token.matcher()));
        if quoted {
            lock(&self.gate_tokens).remove(&name.full().to_ascii_lowercase());
            let why = format!(
                "GitHub's answer for {}{path} quoted the gate's token",
                name.full()
            );
            return Err(match self.revoke(&token) {
                Ok(()) => format!("{why}; the token was revoked"),
                Err(e) => format!("{why}; revoking it failed: {e}"),
            });
        }
        // A token GitHub no longer takes isn't kept: the next gate mints another.
        if answer.status == 401 {
            lock(&self.gate_tokens).remove(&name.full().to_ascii_lowercase());
        }
        let value =
            parsed.map_err(|_| format!("GitHub's answer for {}{path} isn't JSON", name.full()))?;
        Ok((answer.status, value))
    }

    /// One GET as the App itself, with its JWT: its status and its JSON body, null when it isn't
    /// JSON.
    fn app_get(&self, path: &str) -> Result<(u16, Value), String> {
        let jwt = self.jwt(crate::server::unix_now())?;
        let auth = bearer(&jwt)?;
        let answer = http::call(
            self.agent
                .get(&self.api.join(path))
                .header("Accept", "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28")
                .header("Authorization", auth.expose_str().unwrap_or_default())
                .call(),
            "GitHub",
        )?;
        let value = serde_json::from_slice(answer.body.expose()).unwrap_or(Value::Null);
        Ok((answer.status, value))
    }

    /// The App, and its installation on `repo` if GitHub has one that isn't suspended. Only names
    /// of the form GitHub gives them are kept from its answers.
    pub fn on_repo(&self, repo: &RepoName) -> Result<AppOnRepo, String> {
        let app = match self.app_get("/app")? {
            (200, app) => app,
            (status, _) => return Err(format!("GitHub answered HTTP {status} for the App")),
        };
        let (Some(id), Some(slug)) = (app["id"].as_u64(), app["slug"].as_str()) else {
            return Err("GitHub's answer for the App has no id and name".into());
        };
        if !is_slug(slug) {
            return Err("GitHub's name for the App isn't one".into());
        }
        let path = format!("/repos/{}/installation", repo.full());
        let installation = match self.app_get(&path)? {
            (404, _) => None,
            (200, found) if !found["suspended_at"].is_null() => None,
            (200, found) => {
                let of = found["id"].as_u64().filter(|id| *id > 0);
                let permissions = serde_json::from_value(found["permissions"].clone()).ok();
                if found["app_id"].as_u64() != Some(id) {
                    return Err("GitHub's answer names another App's installation".into());
                }
                Some(
                    of.zip(permissions)
                        .ok_or("GitHub's answer for the installation didn't parse")?,
                )
            }
            (status, _) => {
                return Err(format!(
                    "GitHub answered HTTP {status} for the App's installation"
                ));
            }
        };
        Ok(AppOnRepo {
            id,
            slug: slug.to_owned(),
            installation,
        })
    }

    fn repo_get(&self, repo: &str, path: &str) -> Result<Value, String> {
        match self.repo_call(repo, path, None)? {
            (200, value) => Ok(value),
            (status, _) => Err(format!("GitHub answered HTTP {status} for {repo}{path}")),
        }
    }
}

impl Pulls for HttpGitHub {
    fn pull(&self, pr: &PrRef) -> Result<PullRequest, String> {
        parse_pull(&self.repo_get(&pr.repo, &format!("/pulls/{}", pr.number))?)
    }

    fn checks(&self, repo: &str, head: &str) -> Result<Vec<CheckResult>, String> {
        if !is_commit_id(head) {
            return Err("not a commit id".into());
        }
        // Each list in one page, read at once. Across pages, a run re-run or gone after one page
        // was read shifts the rest, and one still in force, such as a failing run beside another
        // suite's passing run of its name, could go unread; one answer can't shift.
        let (mut found, total) = parse_check_runs(&self.repo_get(
            repo,
            &format!("/commits/{head}/check-runs?filter=latest&per_page={PAGE}"),
        )?)?;
        if found.len() < total {
            return Err(format!(
                "GitHub counts {total} check runs on {head}, and the one page of {PAGE} the gate \
                 reads holds {}",
                found.len()
            ));
        }
        // Counted after the runs are read: suites are only ever added, so a count within the
        // limit now was within it when the runs were listed.
        let suites = suite_count(
            &self.repo_get(repo, &format!("/commits/{head}/check-suites?per_page=1"))?,
        )?;
        if suites > MAX_SUITES {
            return Err(format!(
                "{head} has more than {MAX_SUITES} check suites, and GitHub lists check runs from \
                 the newest {MAX_SUITES} alone"
            ));
        }
        let (statuses, total) = parse_statuses(
            &self.repo_get(repo, &format!("/commits/{head}/status?per_page={PAGE}"))?,
        )?;
        if statuses.len() < total {
            return Err(format!(
                "GitHub counts {total} statuses on {head}, and the one page of {PAGE} the gate \
                 reads holds {}",
                statuses.len()
            ));
        }
        found.extend(statuses);
        Ok(found)
    }

    fn required_checks(&self, repo: &str, branch: &str) -> Result<Required, String> {
        // Only active rulesets' rules: GitHub leaves out those of rulesets that only evaluate,
        // or are disabled, so each rule read here binds a merge.
        //
        // One page, read at once. Across pages, a rule deleted after one page was read would
        // shift a rule still in force back onto it, unread; a missed rule is a missed
        // requirement, so the rules must come in one answer.
        let value = self.repo_get(
            repo,
            &format!("/rules/branches/{}?per_page={PAGE}", encode_branch(branch)),
        )?;
        let rules = value
            .as_array()
            .ok_or("GitHub's branch rules aren't a list")?;
        // A full page may be the end or not.
        if rules.len() >= PAGE {
            return Err(format!(
                "the rules on {branch} fill the one page of {PAGE} the gate reads, so it \
                 can't tell they end there"
            ));
        }
        parse_required(rules)
    }

    fn post_gate(&self, repo: &str, head: &str, description: &str) -> Result<(), String> {
        if !is_commit_id(head) {
            return Err("not a commit id".into());
        }
        let body = json!({
            "state": "success",
            "context": GATE_CONTEXT,
            "description": clip(description, 120),
        });
        match self.repo_call(repo, &format!("/statuses/{head}"), Some(&body))? {
            (201, _) => Ok(()),
            (status, _) => Err(format!("GitHub answered HTTP {status} to the status")),
        }
    }

    fn app_id(&self) -> Result<u64, String> {
        if let Some(id) = self.app_id.get() {
            return Ok(*id);
        }
        // Read with the App's JWT, once: it never changes, and a JWT's calls aren't charged to
        // the installations' limit.
        let app = match self.app_get("/app")? {
            (200, app) => app,
            (status, _) => return Err(format!("GitHub answered HTTP {status} for the App")),
        };
        let id = app["id"]
            .as_u64()
            .filter(|id| *id > 0)
            .ok_or("GitHub's answer for the App has no id")?;
        Ok(*self.app_id.get_or_init(|| id))
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The body that asks for a token for exactly one repo, by name, with `permissions`.
pub fn token_request_for(repo: &RepoName, permissions: &[(&str, &str)]) -> Value {
    let permissions: serde_json::Map<String, Value> = permissions
        .iter()
        .map(|(k, v)| ((*k).to_owned(), Value::from(*v)))
        .collect();
    json!({ "repositories": [repo.name], "permissions": permissions })
}

/// The header value for `token`, held as a secret; ureq copies it into the request.
fn bearer(token: &Secret) -> Result<Secret, String> {
    match token.expose_str() {
        Some(t) if is_token_text(t) => Ok(token.bearer()),
        _ => Err("a token with characters a header can't carry".into()),
    }
}

/// Whether `text` holds the signature of `jwt`, its part after the last `.`: the whole JWT, or
/// enough of it to rebuild the rest, as its header is fixed and its claims are guessable.
fn holds_signature(text: &[u8], jwt: &[u8]) -> bool {
    let signature = jwt.rsplit(|b| *b == b'.').next().unwrap_or_default();
    !signature.is_empty() && text.windows(signature.len()).any(|w| w == signature)
}

/// 16 to 4096 printable ASCII characters without spaces, so a token can go in a header and
/// nothing else. GitHub's were 40; its stateless ones, `ghs_<app>_<JWT>`, are about 520.
fn is_token_text(text: &str) -> bool {
    (16..=4096).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_graphic())
}

/// An App's name in its GitHub address.
fn is_slug(text: &str) -> bool {
    (1..=100).contains(&text.len())
        && text
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Whether `text` holds something shaped like a GitHub token, by the prefixes GitHub gives them.
fn names_a_token(text: &str) -> bool {
    ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"]
        .iter()
        .any(|prefix| text.contains(prefix))
}

/// A usable `token` in an answer that wasn't a grant.
fn stray_token(body: &[u8]) -> Option<Secret> {
    take_token(&mut serde_json::from_slice(body).ok()?)
}

/// The answer's `token`, if usable, moved out of the parsed answer rather than copied, so the
/// one copy is the `Secret`, wiped when dropped. An unusable one is wiped too.
fn take_token(answer: &mut Value) -> Option<Secret> {
    let Value::String(text) = answer.get_mut("token")?.take() else {
        return None;
    };
    let token = Secret::from_string(text);
    token
        .expose_str()
        .is_some_and(is_token_text)
        .then_some(token)
}

/// GitHub's answer to a request for a token with `asked`, checked. On a failure after a token
/// was found, returns the token too, so the caller can revoke it. No error quotes the answer.
pub fn check_token_for(
    body: &[u8],
    repo: &RepoName,
    asked: &[(&str, &str)],
    now: u64,
) -> Result<Minted, (String, Option<Secret>)> {
    let fail = |why: &str| (format!("GitHub's token answer {why}"), None);
    let mut answer: Value = serde_json::from_slice(body).map_err(|_| fail("isn't JSON"))?;
    let Some(token) = take_token(&mut answer) else {
        return Err(fail("has no usable token"));
    };
    let refuse = |why: String| Err((format!("GitHub's token {why}"), Some(token.clone())));
    if answer.get("repository_selection").and_then(Value::as_str) != Some("selected") {
        return refuse("isn't limited to selected repos".into());
    }
    let repos: Vec<_> = answer
        .get("repositories")
        .and_then(Value::as_array)
        .map(|repos| {
            repos
                .iter()
                .map(|r| r.get("full_name").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default();
    let only_ours = match repos.as_slice() {
        [Some(full)] => RepoName::parse(full).is_ok_and(|r| r.same(repo)),
        _ => false,
    };
    if !only_ours {
        return refuse(format!("isn't for {} alone", repo.full()));
    }
    let mut permissions = BTreeMap::new();
    for (name, level) in answer
        .get("permissions")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
    {
        let level = level.as_str().unwrap_or("");
        let pair = (name.as_str(), level);
        if pair != IMPLIED && !asked.contains(&pair) {
            return refuse("has a permission it wasn't asked for".into());
        }
        permissions.insert(name.clone(), level.to_owned());
    }
    // And every one asked for, so the answer is the grant asked for and not merely within it.
    if !asked
        .iter()
        .all(|(name, level)| permissions.get(*name).map(String::as_str) == Some(*level))
    {
        return refuse("lacks a permission it was asked for".into());
    }
    let expires_at = answer
        .get("expires_at")
        .and_then(Value::as_str)
        .and_then(parse_utc);
    match expires_at {
        Some(at) if at > now && at <= now + MAX_LIFETIME => Ok(Minted {
            token,
            expires_at: at,
            permissions,
        }),
        _ => refuse("doesn't expire within the hour".into()),
    }
}

fn parse_key(pem: &[u8]) -> Result<RsaKeyPair, String> {
    // Neither error says anything about the key's contents.
    if let Ok(der) = PrivatePkcs1KeyDer::from_pem_slice(pem) {
        return RsaKeyPair::from_der(der.secret_pkcs1_der())
            .map_err(|_| "the App's private key isn't a usable RSA key".to_owned());
    }
    if let Ok(der) = PrivatePkcs8KeyDer::from_pem_slice(pem) {
        return RsaKeyPair::from_pkcs8(der.secret_pkcs8_der())
            .map_err(|_| "the App's private key isn't a usable RSA key".to_owned());
    }
    Err("the App's private key isn't an RSA private key in PEM".to_owned())
}

/// Base64url without padding, as JWTs use.
pub fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (i, &b)| n | (u32::from(b) << (16 - 8 * i)));
        for i in 0..=chunk.len() {
            out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

/// `YYYY-MM-DDTHH:MM:SSZ` as Unix seconds; None for any other form, or a time before 1970.
pub fn parse_utc(text: &str) -> Option<u64> {
    let b = text.as_bytes();
    if b.len() != 20
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
        || b[19] != b'Z'
    {
        return None;
    }
    let num = |from: usize, to: usize| -> Option<i64> {
        let digits = &text[from..to];
        digits
            .bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| digits.parse().ok())
            .flatten()
    };
    let (year, month, day) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (hour, minute, second) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let month_days = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if !(1..=12).contains(&month)
        || day < 1
        || day > month_days[(month - 1) as usize]
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let seconds = days_from_civil(year, month, day) * 86400 + hour * 3600 + minute * 60 + second;
    u64::try_from(seconds).ok()
}

/// Unix seconds as `YYYY-MM-DDTHH:MM:SSZ`.
pub fn format_utc(seconds: u64) -> String {
    let days = (seconds / 86400) as i64;
    let rest = seconds % 86400;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rest / 3600,
        rest % 3600 / 60,
        rest % 60
    )
}

/// Days since 1970-01-01 of a proleptic Gregorian date (Howard Hinnant's algorithm).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn parses_repo_names() {
        let repo = RepoName::parse("Owner-1/repo.name_x").unwrap();
        assert_eq!(repo.full(), "Owner-1/repo.name_x");
        assert!(repo.same(&RepoName::parse("owner-1/REPO.name_x").unwrap()));
        for bad in [
            "", "o", "o/", "/r", "o/r/x", "o/..", "o/.", "o r/x", "o/r?", "o_x/r", "o/r#1",
        ] {
            assert!(RepoName::parse(bad).is_err(), "{bad}");
        }
        assert!(RepoName::parse(&format!("{}/r", "o".repeat(40))).is_err());
        assert!(RepoName::parse(&format!("o/{}", "r".repeat(101))).is_err());
    }

    #[test]
    fn the_request_names_one_repo_and_the_fewest_permissions() {
        let repo = RepoName::parse("o/r").unwrap();
        let asked =
            |role, changes_ci| token_request_for(&repo, permissions_for(role, changes_ci).unwrap());
        assert_eq!(
            asked("builder", false),
            json!({
                "repositories": ["r"],
                "permissions": {
                    "actions": "read",
                    "checks": "read",
                    "contents": "write",
                    "pull_requests": "write",
                },
            })
        );
        assert_eq!(
            asked("reviewer", false),
            json!({
                "repositories": ["r"],
                "permissions": {"checks": "read", "contents": "read", "pull_requests": "read"},
            })
        );
        assert_eq!(
            asked("dispatch", false),
            json!({"repositories": ["r"], "permissions": {"contents": "read"}})
        );
        assert_eq!(
            asked("dispatcher", false),
            json!({
                "repositories": ["r"],
                "permissions": {
                    "actions": "write",
                    "checks": "read",
                    "contents": "write",
                    "issues": "read",
                    "pull_requests": "write",
                },
            })
        );
        // A builder in a project whose builders may change CI asks for `workflows` too.
        assert_eq!(
            asked("builder", true),
            json!({
                "repositories": ["r"],
                "permissions": {
                    "actions": "read",
                    "checks": "read",
                    "contents": "write",
                    "pull_requests": "write",
                    "workflows": "write",
                },
            })
        );
    }

    #[test]
    fn only_a_builder_and_a_dispatcher_write_and_no_role_touches_what_the_owner_keeps() {
        let lists = ROLES.iter().chain([
            &("builder", BUILDER_CHANGING_CI),
            &("gate", GATE_PERMISSIONS),
        ]);
        for (role, permissions) in lists {
            for (name, level) in *permissions {
                assert!(matches!(*level, "read" | "write"), "{role}: {name}");
                assert!(
                    *level == "read" || matches!(*role, "builder" | "dispatcher" | "gate"),
                    "{role} may write {name}"
                );
                // The repo's settings and rules, and secrets, are no one's, and no one writes issues
                // or their labels.
                assert!(
                    !matches!(*name, "administration" | "secrets")
                        && (*name, *level) != ("issues", "write"),
                    "{role}: {name}"
                );
                // Commit statuses are the gate's alone, and CI files the chosen builders'.
                assert!(*name != "statuses" || *role == "gate", "{role}: {name}");
                assert!(
                    *name != "workflows" || *permissions == BUILDER_CHANGING_CI,
                    "{role}: {name}"
                );
            }
        }
        // The chosen builder's list is the builder's and `workflows: write`, and nothing else.
        let mut chosen = BUILDER.to_vec();
        chosen.push(("workflows", "write"));
        assert_eq!(BUILDER_CHANGING_CI, chosen.as_slice());
        // No other role's token changes with the setting.
        for (role, permissions) in ROLES {
            assert_eq!(permissions_for(role, false), Some(*permissions), "{role}");
            if *role != "builder" {
                assert_eq!(permissions_for(role, true), Some(*permissions), "{role}");
            }
        }
        assert_eq!(permissions_for("builder", true), Some(BUILDER_CHANGING_CI));
        for role in ["", "Builder", "owner", "admin", "reviewer ", "gate"] {
            for changes_ci in [false, true] {
                assert_eq!(permissions_for(role, changes_ci), None, "{role:?}");
            }
        }
    }

    fn answer(extra: Value) -> Vec<u8> {
        let mut base = json!({
            "token": "ghs_test0123456789",
            "expires_at": "2026-12-14T13:00:00Z",
            "permissions": {"actions": "read", "checks": "read", "contents": "write",
                            "metadata": "read", "pull_requests": "write"},
            "repository_selection": "selected",
            "repositories": [{"full_name": "o/r"}],
        });
        for (k, v) in extra.as_object().unwrap() {
            base[k] = v.clone();
        }
        base.to_string().into_bytes()
    }

    #[test]
    fn checks_the_token_answer() {
        let repo = RepoName::parse("O/R").unwrap();
        let now = parse_utc("2026-12-14T12:00:00Z").unwrap();
        let check_token =
            |body: &[u8], repo: &RepoName, now| check_token_for(body, repo, BUILDER, now);
        let minted = check_token(&answer(json!({})), &repo, now).unwrap();
        assert_eq!(minted.token.expose(), b"ghs_test0123456789");
        assert_eq!(minted.expires_at, now + 3600);
        let refused = [
            json!({"repository_selection": "all"}),
            json!({"repositories": [{"full_name": "o/r"}, {"full_name": "o/other"}]}),
            json!({"repositories": [{"full_name": "o/other"}]}),
            json!({"repositories": []}),
            json!({"permissions": {"administration": "write"}}),
            json!({"permissions": {"checks": "write"}}),
            // `workflows` that wasn't asked for, as for a builder whose project isn't chosen.
            json!({"permissions": {"actions": "read", "checks": "read", "contents": "write",
                                   "metadata": "read", "pull_requests": "write",
                                   "workflows": "write"}}),
            json!({"permissions": {"contents": "write", "metadata": "read"}}),
            json!({"permissions": {}}),
            json!({"permissions": null}),
            json!({"expires_at": "2026-12-14T14:00:00Z"}),
            json!({"expires_at": "2026-12-14T11:59:00Z"}),
            json!({"expires_at": "soon"}),
        ];
        for extra in refused {
            let (why, token) = check_token(&answer(extra.clone()), &repo, now).unwrap_err();
            assert!(
                token.is_some(),
                "{extra}: the token should come back to revoke"
            );
            assert!(!why.contains("ghs_test0123456789"), "{why}");
        }
        for body in [
            b"not json".to_vec(),
            answer(json!({"token": 5})),
            answer(json!({"token": "has space in it, sixteen"})),
            answer(json!({"token": "ghs_short"})),
        ] {
            let (why, token) = check_token(&body, &repo, now).unwrap_err();
            assert!(token.is_none());
            assert!(!why.contains("ghs_test"));
        }
    }

    #[test]
    fn a_chosen_builders_token_is_the_grant_asked_for() {
        let repo = RepoName::parse("o/r").unwrap();
        let now = parse_utc("2026-12-14T12:00:00Z").unwrap();
        let chosen = |permissions: Value| {
            check_token_for(
                &answer(json!({ "permissions": permissions })),
                &repo,
                BUILDER_CHANGING_CI,
                now,
            )
        };
        let minted = chosen(json!({
            "actions": "read", "checks": "read", "contents": "write", "metadata": "read",
            "pull_requests": "write", "workflows": "write",
        }))
        .unwrap();
        assert_eq!(
            minted.permissions.get("workflows").map(String::as_str),
            Some("write")
        );
        // Without `workflows`, it isn't the grant asked for.
        let (_, token) = chosen(json!({
            "actions": "read", "checks": "read", "contents": "write", "metadata": "read",
            "pull_requests": "write",
        }))
        .unwrap_err();
        assert!(token.is_some());
    }

    #[test]
    fn a_reviewers_token_with_contents_write_is_refused() {
        let repo = RepoName::parse("o/r").unwrap();
        let now = parse_utc("2026-12-14T12:00:00Z").unwrap();
        let reviewer = |permissions: Value| {
            check_token_for(
                &answer(json!({ "permissions": permissions })),
                &repo,
                REVIEWER,
                now,
            )
        };
        let minted = reviewer(
            json!({"checks": "read", "contents": "read", "metadata": "read",
                                     "pull_requests": "read"}),
        )
        .unwrap();
        assert_eq!(
            minted.permissions.get("contents").map(String::as_str),
            Some("read")
        );
        for wider in [
            json!({"checks": "read", "contents": "write", "metadata": "read", "pull_requests": "read"}),
            json!({"checks": "read", "contents": "read", "metadata": "read", "pull_requests": "write"}),
            // The builder's whole grant, as a reviewer's.
            json!({"actions": "read", "checks": "read", "contents": "write", "metadata": "read",
                   "pull_requests": "write"}),
        ] {
            let (_, token) = reviewer(wider.clone()).unwrap_err();
            assert!(
                token.is_some(),
                "{wider}: the token should come back to revoke"
            );
        }
    }

    #[test]
    fn an_echo_is_a_token_holding_the_jwts_signature() {
        // Two throwaway keys: the App's, and one standing in for GitHub's.
        let jwt = || {
            let made = std::process::Command::new("openssl")
                .args(["genrsa", "-traditional", "2048"])
                .stderr(std::process::Stdio::null())
                .output()
                .ok()
                .filter(|made| made.status.success())?;
            let app = HttpGitHub::new(
                Base::parse("https://api.github.com").unwrap(),
                "Iv1.test".into(),
                BTreeMap::new(),
                &Secret::new(made.stdout),
            )
            .unwrap();
            Some(app.jwt(1_800_000_000).unwrap())
        };
        let (Some(ours), Some(githubs)) = (jwt(), jwt()) else {
            eprintln!("skipped: no openssl here");
            return;
        };
        let ours = ours.expose_str().unwrap();
        let (header, rest) = ours.split_once('.').unwrap();
        let (_, signature) = rest.split_once('.').unwrap();
        for echo in [
            ours.to_owned(),
            format!("ghs_42_{ours}"),
            format!("ghs_42_{rest}"),
            format!("ghs_42_{signature}"),
        ] {
            assert!(holds_signature(echo.as_bytes(), ours.as_bytes()), "{echo}");
        }
        // GitHub's own token, signed with another key, shares the header and the claims' shape.
        let githubs = format!("ghs_42_{}", githubs.expose_str().unwrap());
        assert!(githubs.starts_with(&format!("ghs_42_{header}.")));
        assert!(!holds_signature(githubs.as_bytes(), ours.as_bytes()));
        assert!(!holds_signature(
            format!("ghs_42_{header}.{}", &signature[1..]).as_bytes(),
            ours.as_bytes()
        ));
        assert!(!holds_signature(b"anything", b""));
        assert!(!holds_signature(b"", ours.as_bytes()));
    }

    #[test]
    fn knows_a_token_by_its_prefix() {
        assert!(names_a_token(": Bad credentials for ghs_abc"));
        assert!(names_a_token(": github_pat_11ABC"));
        assert!(!names_a_token(": Resource not accessible by integration"));
    }

    #[test]
    fn encodes_base64url() {
        assert_eq!(base64url(b""), "");
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(b"fo"), "Zm8");
        assert_eq!(base64url(b"foo"), "Zm9v");
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
    }

    #[test]
    fn parses_and_formats_utc() {
        assert_eq!(parse_utc("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_utc("2016-07-11T22:14:10Z"), Some(1468275250));
        assert_eq!(parse_utc("2024-02-29T00:00:00Z"), Some(1709164800));
        for bad in [
            "2023-02-29T00:00:00Z",
            "2016-07-11 22:14:10Z",
            "2016-07-11T22:14:10+00:00",
            "2016-13-11T22:14:10Z",
            "2016-07-11T24:14:10Z",
            "1969-12-31T23:59:59Z",
            "+016-07-11T22:14:10Z",
        ] {
            assert_eq!(parse_utc(bad), None, "{bad}");
        }
        assert_eq!(format_utc(1468275250), "2016-07-11T22:14:10Z");
    }

    proptest! {
        #[test]
        fn utc_round_trips(seconds in 0u64..253_402_300_800) {
            prop_assert_eq!(parse_utc(&format_utc(seconds)), Some(seconds));
        }
    }
}
