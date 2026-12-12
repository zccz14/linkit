//! Cybion Thread Token verification, per-user scope authorization, and the
//! `/.well-known/agent.md` guide for Agents calling Linkit on a user's behalf.
//!
//! Cybion signs short-lived EdDSA JWTs (`create_thread_token`) whose `iss` is
//! `https://cybion.ntnl.io`, `sub` is the calling Thread ID, and `user_id` is
//! the owning Auth Mini user ID. Public keys are published at
//! `https://cybion.ntnl.io/.well-known/jwks.json`.
//!
//! Verification proves *which* user's Thread is calling; authorization stays
//! entirely in Linkit via each user's configured scope list (empty by default).

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use axum::http::Method;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::Serialize;
use serde_json::Value;
use sqlx::SqlitePool;
use tokio::sync::RwLock;

use crate::AppError;

pub const CYBION_ISSUER: &str = "https://cybion.ntnl.io";
pub const CYBION_JWKS_URL: &str = "https://cybion.ntnl.io/.well-known/jwks.json";
const DEFAULT_PUBLIC_ORIGIN: &str = "https://linkit.ntnl.io";
const REFRESH_FLOOR_SECONDS: i64 = 15;
const JWKS_TIMEOUT: Duration = Duration::from_secs(5);

pub const SCOPE_MESSAGES_READ: &str = "messages:read";
pub const SCOPE_MESSAGES_WRITE: &str = "messages:write";
pub const SCOPE_DIRECTORY_READ: &str = "directory:read";
pub const SCOPE_CONVERSATIONS_MANAGE: &str = "conversations:manage";
pub const SCOPE_PROFILE_WRITE: &str = "profile:write";

pub const ALL_SCOPES: &[&str] = &[
    SCOPE_MESSAGES_READ,
    SCOPE_MESSAGES_WRITE,
    SCOPE_DIRECTORY_READ,
    SCOPE_CONVERSATIONS_MANAGE,
    SCOPE_PROFILE_WRITE,
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedThreadToken {
    pub thread_id: String,
    pub user_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RequiredScope {
    /// Allowed when the user has enabled at least one Cybion thread token scope.
    Any,
    /// Allowed only when the user has explicitly enabled this scope.
    Scope(&'static str),
    /// Never accessible to Cybion thread tokens.
    Denied,
}

#[derive(Clone, Debug, Serialize)]
pub struct CybionThreadTokenSettings {
    pub issuer: String,
    pub agent_guide_url: String,
    pub available_scopes: Vec<String>,
    pub scopes: Vec<String>,
    pub updated_at: Option<i64>,
}

#[derive(Default)]
struct CachedKeys {
    keys: HashMap<String, [u8; 32]>,
    attempted_at: Option<i64>,
}

#[derive(Clone)]
pub struct ThreadTokenVerifier {
    issuer: String,
    jwks_url: Option<String>,
    http: reqwest::Client,
    cached: Arc<RwLock<CachedKeys>>,
}

impl Default for ThreadTokenVerifier {
    fn default() -> Self {
        Self::new()
    }
}

impl ThreadTokenVerifier {
    pub fn new() -> Self {
        Self::with_jwks_url(CYBION_ISSUER, CYBION_JWKS_URL)
    }

    pub fn with_jwks_url(issuer: impl Into<String>, jwks_url: impl Into<String>) -> Self {
        let http = reqwest::Client::builder()
            .timeout(JWKS_TIMEOUT)
            .build()
            .expect("reqwest client builder with timeout is valid");
        Self {
            issuer: issuer.into(),
            jwks_url: Some(jwks_url.into()),
            http,
            cached: Arc::new(RwLock::new(CachedKeys::default())),
        }
    }

    #[cfg(test)]
    pub fn pinned(keys: HashMap<String, [u8; 32]>) -> Self {
        Self {
            issuer: CYBION_ISSUER.to_owned(),
            jwks_url: None,
            http: reqwest::Client::new(),
            cached: Arc::new(RwLock::new(CachedKeys {
                keys,
                attempted_at: None,
            })),
        }
    }

    pub fn issuer(&self) -> &str {
        &self.issuer
    }

    /// Cheap routing check on the unverified JWT payload `iss`. Never trusted on
    /// its own: `verify` still checks the Ed25519 signature, `iss`, and `exp`.
    pub fn looks_like_thread_token(&self, token: &str) -> bool {
        let mut segments = token.split('.');
        let (Some(_header), Some(payload), Some(_sig), None) = (
            segments.next(),
            segments.next(),
            segments.next(),
            segments.next(),
        ) else {
            return false;
        };
        decode_json(payload)
            .ok()
            .and_then(|claims| {
                claims
                    .get("iss")
                    .and_then(Value::as_str)
                    .map(|iss| iss == self.issuer)
            })
            .unwrap_or(false)
    }

    pub async fn verify(&self, token: &str) -> Result<VerifiedThreadToken, AppError> {
        let parsed = ParsedToken::parse(token)?;
        let public_key = self.key(&parsed.kid).await?;
        UnparsedPublicKey::new(&ED25519, &public_key)
            .verify(parsed.signing_input.as_bytes(), &parsed.signature)
            .map_err(|_| AppError::unauthorized("invalid Cybion thread token signature"))?;

        if parsed.claims.get("iss").and_then(Value::as_str) != Some(self.issuer.as_str()) {
            return Err(AppError::unauthorized("invalid Cybion thread token issuer"));
        }
        let now = chrono::Utc::now().timestamp();
        let exp = parsed
            .claims
            .get("exp")
            .and_then(Value::as_i64)
            .ok_or_else(|| AppError::unauthorized("Cybion thread token is missing exp"))?;
        if exp <= now {
            return Err(AppError::unauthorized(
                "Cybion thread token has expired; mint a fresh token with create_thread_token",
            ));
        }
        if let Some(nbf) = parsed.claims.get("nbf").and_then(Value::as_i64)
            && nbf > now
        {
            return Err(AppError::unauthorized(
                "Cybion thread token is not valid yet",
            ));
        }
        let thread_id = parsed
            .claims
            .get("sub")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| AppError::unauthorized("Cybion thread token is missing sub"))?
            .to_owned();
        let user_id = parsed
            .claims
            .get("user_id")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| AppError::unauthorized("Cybion thread token is missing user_id"))?
            .to_owned();
        Ok(VerifiedThreadToken { thread_id, user_id })
    }

    async fn key(&self, kid: &str) -> Result<[u8; 32], AppError> {
        if let Some(key) = self.cached.read().await.keys.get(kid).copied() {
            return Ok(key);
        }
        let refresh_result = self.refresh().await;
        if let Some(key) = self.cached.read().await.keys.get(kid).copied() {
            return Ok(key);
        }
        if let Err(error) = refresh_result
            && self.cached.read().await.keys.is_empty()
        {
            return Err(error);
        }
        Err(AppError::unauthorized(
            "unknown Cybion thread token signing key",
        ))
    }

    async fn refresh(&self) -> Result<(), AppError> {
        let Some(url) = self.jwks_url.as_deref() else {
            return Ok(());
        };
        let now = chrono::Utc::now().timestamp();
        {
            let cached = self.cached.read().await;
            if let Some(attempted_at) = cached.attempted_at
                && now - attempted_at < REFRESH_FLOOR_SECONDS
            {
                return Ok(());
            }
        }
        self.cached.write().await.attempted_at = Some(now);
        let response = self.http.get(url).send().await.map_err(|error| {
            tracing::warn!(%error, "failed to fetch Cybion JWKS");
            AppError::unavailable("Cybion JWKS is unavailable")
        })?;
        if !response.status().is_success() {
            tracing::warn!(status = %response.status(), "Cybion JWKS returned non-success status");
            return Err(AppError::unavailable("Cybion JWKS is unavailable"));
        }
        let document: Value = response.json().await.map_err(|error| {
            tracing::warn!(%error, "failed to parse Cybion JWKS");
            AppError::unavailable("Cybion JWKS is unavailable")
        })?;
        let keys = parse_jwks(&document);
        if keys.is_empty() {
            return Err(AppError::unavailable(
                "Cybion JWKS contains no Ed25519 keys",
            ));
        }
        self.cached.write().await.keys = keys;
        Ok(())
    }
}

struct ParsedToken {
    kid: String,
    signing_input: String,
    signature: [u8; 64],
    claims: Value,
}

impl ParsedToken {
    fn parse(token: &str) -> Result<Self, AppError> {
        let mut segments = token.split('.');
        let (Some(header), Some(payload), Some(signature), None) = (
            segments.next(),
            segments.next(),
            segments.next(),
            segments.next(),
        ) else {
            return Err(AppError::unauthorized("invalid Cybion thread token format"));
        };
        let header_json = decode_json(header)?;
        if header_json.get("alg").and_then(Value::as_str) != Some("EdDSA") {
            return Err(AppError::unauthorized(
                "unsupported Cybion thread token algorithm",
            ));
        }
        let kid = header_json
            .get("kid")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| AppError::unauthorized("Cybion thread token is missing kid"))?
            .to_owned();
        let claims = decode_json(payload)?;
        let signature_bytes = URL_SAFE_NO_PAD
            .decode(signature)
            .map_err(|_| AppError::unauthorized("invalid Cybion thread token signature"))?;
        let signature: [u8; 64] = signature_bytes
            .try_into()
            .map_err(|_| AppError::unauthorized("invalid Cybion thread token signature length"))?;
        Ok(Self {
            kid,
            signing_input: format!("{header}.{payload}"),
            signature,
            claims,
        })
    }
}

fn decode_json(segment: &str) -> Result<Value, AppError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(segment)
        .map_err(|_| AppError::unauthorized("invalid Cybion thread token encoding"))?;
    serde_json::from_slice(&bytes)
        .map_err(|_| AppError::unauthorized("invalid Cybion thread token payload"))
}

fn parse_jwks(document: &Value) -> HashMap<String, [u8; 32]> {
    let mut keys = HashMap::new();
    let Some(items) = document.get("keys").and_then(Value::as_array) else {
        return keys;
    };
    for item in items {
        if item.get("kty").and_then(Value::as_str) != Some("OKP")
            || item.get("crv").and_then(Value::as_str) != Some("Ed25519")
        {
            continue;
        }
        let (Some(kid), Some(x)) = (
            item.get("kid").and_then(Value::as_str),
            item.get("x").and_then(Value::as_str),
        ) else {
            continue;
        };
        if let Ok(bytes) = URL_SAFE_NO_PAD.decode(x)
            && let Ok(key) = <[u8; 32]>::try_from(bytes)
        {
            keys.insert(kid.to_owned(), key);
        }
    }
    keys
}

pub fn normalize_scopes(raw: Vec<String>) -> Result<Vec<String>, AppError> {
    let mut requested = HashSet::with_capacity(raw.len());
    for scope in raw {
        let trimmed = scope.trim();
        if !ALL_SCOPES.contains(&trimmed) {
            return Err(AppError::bad_request(format!(
                "unknown Cybion thread token scope: {trimmed}"
            )));
        }
        requested.insert(trimmed.to_owned());
    }
    Ok(ALL_SCOPES
        .iter()
        .filter(|scope| requested.contains(**scope))
        .map(|scope| (*scope).to_owned())
        .collect())
}

pub fn required_scope(method: &Method, path: &str) -> RequiredScope {
    let segments: Vec<&str> = path
        .trim_matches('/')
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    match (method, segments.as_slice()) {
        (&Method::GET, ["api", "me"]) => RequiredScope::Any,

        (&Method::GET, ["api", "unread-count"])
        | (&Method::GET, ["api", "events"])
        | (&Method::GET, ["api", "conversations"])
        | (&Method::GET, ["api", "conversations", _])
        | (&Method::GET, ["api", "conversations", _, "messages"])
        | (&Method::GET, ["api", "attachments", _, "content"])
        | (&Method::GET, ["api", "attachments", _, "avatar"]) => {
            RequiredScope::Scope(SCOPE_MESSAGES_READ)
        }

        (&Method::POST, ["api", "conversations", _, "messages"])
        | (&Method::POST, ["api", "conversations", "direct", _])
        | (&Method::POST, ["api", "conversations", _, "read"])
        | (&Method::POST, ["api", "attachments"]) => RequiredScope::Scope(SCOPE_MESSAGES_WRITE),

        (&Method::GET, ["api", "users"])
        | (&Method::GET, ["api", "users", "search"])
        | (&Method::GET, ["api", "users", _])
        | (&Method::POST, ["api", "user-notes", "batch"]) => {
            RequiredScope::Scope(SCOPE_DIRECTORY_READ)
        }

        (&Method::POST, ["api", "conversations"])
        | (&Method::PATCH, ["api", "conversations", _])
        | (&Method::DELETE, ["api", "conversations", _])
        | (&Method::POST, ["api", "conversations", _, "members"])
        | (&Method::DELETE, ["api", "conversations", _, "members"]) => {
            RequiredScope::Scope(SCOPE_CONVERSATIONS_MANAGE)
        }

        (&Method::PUT, ["api", "profile"])
        | (&Method::PUT, ["api", "user-notes", _])
        | (&Method::DELETE, ["api", "user-notes", _]) => RequiredScope::Scope(SCOPE_PROFILE_WRITE),

        _ => RequiredScope::Denied,
    }
}

pub async fn authorize(
    db: &SqlitePool,
    user_id: &str,
    method: &Method,
    path: &str,
) -> Result<(), AppError> {
    let required = required_scope(method, path);
    if required == RequiredScope::Denied {
        return Err(AppError::forbidden(
            "Cybion thread tokens cannot access this endpoint",
        ));
    }
    let user_type: Option<String> = sqlx::query_scalar("SELECT type FROM users WHERE id=?")
        .bind(user_id)
        .fetch_optional(db)
        .await?;
    if user_type.as_deref() != Some("human") {
        return Err(AppError::forbidden(
            "Cybion thread token access is not enabled for this user; configure allowed scopes in Linkit settings",
        ));
    }
    match required {
        RequiredScope::Any => {
            let count: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM cybion_thread_token_scopes WHERE user_id=?",
            )
            .bind(user_id)
            .fetch_one(db)
            .await?;
            if count == 0 {
                return Err(AppError::forbidden(
                    "Cybion thread token access is not enabled for this user; configure allowed scopes in Linkit settings",
                ));
            }
            Ok(())
        }
        RequiredScope::Scope(scope) => {
            let allowed: Option<i64> = sqlx::query_scalar(
                "SELECT 1 FROM cybion_thread_token_scopes WHERE user_id=? AND scope=?",
            )
            .bind(user_id)
            .bind(scope)
            .fetch_optional(db)
            .await?;
            if allowed.is_none() {
                return Err(AppError::forbidden(format!(
                    "Cybion thread token is missing required scope \"{scope}\"; enable it in Linkit settings"
                )));
            }
            Ok(())
        }
        RequiredScope::Denied => unreachable!(),
    }
}

pub async fn read_settings(
    db: &SqlitePool,
    user_id: &str,
    issuer: &str,
    public_origin: &str,
) -> Result<CybionThreadTokenSettings, AppError> {
    let rows: Vec<(String, i64)> =
        sqlx::query_as("SELECT scope,updated_at FROM cybion_thread_token_scopes WHERE user_id=?")
            .bind(user_id)
            .fetch_all(db)
            .await?;
    let updated_at = rows.iter().map(|(_, updated)| *updated).max();
    let enabled: HashSet<String> = rows.into_iter().map(|(scope, _)| scope).collect();
    let scopes = ALL_SCOPES
        .iter()
        .filter(|scope| enabled.contains(**scope))
        .map(|scope| (*scope).to_owned())
        .collect();
    let origin = normalized_origin(public_origin);
    Ok(CybionThreadTokenSettings {
        issuer: issuer.to_owned(),
        agent_guide_url: format!("{origin}/.well-known/agent.md"),
        available_scopes: ALL_SCOPES.iter().map(|scope| (*scope).to_owned()).collect(),
        scopes,
        updated_at,
    })
}

pub async fn save_scopes(
    db: &SqlitePool,
    user_id: &str,
    raw_scopes: Vec<String>,
) -> Result<Vec<String>, AppError> {
    let scopes = normalize_scopes(raw_scopes)?;
    let now = chrono::Utc::now().timestamp();
    let mut tx = db.begin().await?;
    sqlx::query("DELETE FROM cybion_thread_token_scopes WHERE user_id=?")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    for scope in &scopes {
        sqlx::query(
            "INSERT INTO cybion_thread_token_scopes(user_id,scope,updated_at) VALUES(?,?,?)",
        )
        .bind(user_id)
        .bind(scope)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(scopes)
}

pub fn normalized_origin(public_origin: &str) -> &str {
    let trimmed = public_origin.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        DEFAULT_PUBLIC_ORIGIN
    } else {
        trimmed
    }
}

pub fn render_agent_guide(public_origin: &str, issuer: &str) -> String {
    let origin = normalized_origin(public_origin);
    format!(
        r#"# Linkit Agent API Guide

Linkit (`{origin}`) is a profile and instant-messaging service. Cybion Threads can call Linkit's HTTP API on behalf of their owning user using a short-lived Cybion Thread Token — no static API key is needed.

## Authentication

1. Mint a fresh Cybion Thread Token by calling `create_thread_token`.
   - Issuer (`iss`): `{issuer}`
   - Claims verified by Linkit: EdDSA signature against `{issuer}/.well-known/jwks.json`, `iss`, `exp`, `sub` (Thread ID), and `user_id` (owning Auth Mini user ID).
   - Tokens expire in **60 seconds**. Always mint a fresh token right before each request; never cache or persist it.
2. Send the token in the `Authorization` header:

```text
Authorization: Bearer <thread_token>
```

## Authorization & Scopes

All scopes are **disabled by default** for every user. Before an Agent can call Linkit on a user's behalf, the user must enable the needed scopes at:

- `{origin}/#/settings/cybion`

| Scope | Purpose | Allowed endpoints |
| --- | --- | --- |
| `messages:read` | Read conversations, message history, unread count, events, and attachments | `GET /api/conversations`, `GET /api/conversations/{{id}}`, `GET /api/conversations/{{id}}/messages`, `GET /api/unread-count`, `GET /api/events`, `GET /api/attachments/{{id}}/content`, `GET /api/attachments/{{id}}/avatar` |
| `messages:write` | Open direct conversations, send messages, upload attachments, mark conversations read | `POST /api/conversations/direct/{{identifier}}`, `POST /api/conversations/{{id}}/messages`, `POST /api/attachments`, `POST /api/conversations/{{id}}/read` |
| `directory:read` | Search users, list directory, inspect profiles, read personal notes | `GET /api/users`, `GET /api/users/search?query=...`, `GET /api/users/{{username}}`, `POST /api/user-notes/batch` |
| `conversations:manage` | Create, rename, or delete groups and manage group members | `POST /api/conversations`, `PATCH /api/conversations/{{id}}`, `DELETE /api/conversations/{{id}}`, `POST /api/conversations/{{id}}/members`, `DELETE /api/conversations/{{id}}/members` |
| `profile:write` | Edit the user's profile and personal notes on other users | `PUT /api/profile`, `PUT /api/user-notes/{{user_id}}`, `DELETE /api/user-notes/{{user_id}}` |

Additional rules:

- `GET /api/me` succeeds whenever **at least one** scope is enabled for the user.
- High-privilege control planes are **never** accessible to Thread Tokens: `/api/settings/*`, `/api/user-api-keys*`, `/api/bots*`, `/api/admin/*`, and `?act_as=...`.

## Common Workflows

### 1. Check current user identity

Requires at least one enabled scope:

```bash
curl --fail-with-body "{origin}/api/me" \
  -H "Authorization: Bearer $THREAD_TOKEN"
```

### 2. Find a user (`directory:read`)

Search by username, personal note, or user UUID (returns up to 5 matches with `user_id` and `username`):

```bash
curl --fail-with-body "{origin}/api/users/search?query=alice" \
  -H "Authorization: Bearer $THREAD_TOKEN"
```

### 3. List conversations and read messages (`messages:read`)

List conversations ordered by most recent activity:

```bash
curl --fail-with-body "{origin}/api/conversations" \
  -H "Authorization: Bearer $THREAD_TOKEN"
```

Read messages in a conversation (supports `?before_cursor=...` and `?after_cursor=...` from `older_cursor` / `newer_cursor`):

```bash
curl --fail-with-body "{origin}/api/conversations/$CONVERSATION_ID/messages" \
  -H "Authorization: Bearer $THREAD_TOKEN"
```

### 4. Send a direct message (`messages:write`)

Open or reuse the direct conversation with a target user (`identifier` may be a `user_id` UUID or exact `username`, including your own to message yourself), then post a message to the returned conversation `id`:

```bash
CONVERSATION_ID=$(curl --fail-with-body -sS -X POST \
  "{origin}/api/conversations/direct/$TARGET_IDENTIFIER" \
  -H "Authorization: Bearer $THREAD_TOKEN" | jq -r '.id')

curl --fail-with-body -X POST \
  "{origin}/api/conversations/$CONVERSATION_ID/messages" \
  -H "Authorization: Bearer $THREAD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{{"body":"Hello from Cybion.","attachment_ids":[],"urgent":false}}'
```

Notes on sending messages:

- Messages are sent as the owning user (`sender_kind: "user"`), triggering normal unread counts, SSE updates, and Bark notifications.
- Mention a member in `body` using `<@user_id>`.
- To send files or images, upload first with `POST /api/attachments` (`multipart/form-data`, field name `file`) and pass the returned attachment `id` in `attachment_ids`.
- Set `"urgent": true` only when the user explicitly wants an urgent notification.

### 5. Mark a conversation read (`messages:write`)

```bash
curl --fail-with-body -X POST \
  "{origin}/api/conversations/$CONVERSATION_ID/read" \
  -H "Authorization: Bearer $THREAD_TOKEN"
```

### 6. Create or manage a group (`conversations:manage`)

```bash
curl --fail-with-body -X POST "{origin}/api/conversations" \
  -H "Authorization: Bearer $THREAD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{{"title":"Project Sync","user_ids":["USER_ID_1","USER_ID_2"]}}'
```

## Error Handling

Errors use the JSON shape `{{"error":{{"message":"...","code":403}}}}`:

- `401 Unauthorized` — Token is invalid or expired. Call `create_thread_token` to mint a fresh token and retry once.
- `403 Forbidden` — The user has not granted the required scope (the error message names the missing scope) or the endpoint is off-limits to Thread Tokens. Ask the user to enable the needed scope at `{origin}/#/settings/cybion`.
- `404 Not Found` — The target user, conversation, or attachment does not exist or the user is not a member of that conversation.
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, routing::get};
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use serde_json::json;

    fn sign(key: &Ed25519KeyPair, kid: &str, claims: Value) -> String {
        let header =
            URL_SAFE_NO_PAD.encode(json!({"alg": "EdDSA", "kid": kid, "typ": "JWT"}).to_string());
        let payload = URL_SAFE_NO_PAD.encode(claims.to_string());
        let message = format!("{header}.{payload}");
        let sig = key.sign(message.as_bytes());
        format!("{message}.{}", URL_SAFE_NO_PAD.encode(sig.as_ref()))
    }

    fn key_pair(seed: u8) -> (Ed25519KeyPair, [u8; 32]) {
        let pair = Ed25519KeyPair::from_seed_unchecked(&[seed; 32]).unwrap();
        let pub_bytes: [u8; 32] = pair.public_key().as_ref().try_into().unwrap();
        (pair, pub_bytes)
    }

    fn valid_claims(thread_id: &str, user_id: &str) -> Value {
        let now = chrono::Utc::now().timestamp();
        json!({
            "iss": CYBION_ISSUER,
            "sub": thread_id,
            "user_id": user_id,
            "iat": now,
            "exp": now + 60,
        })
    }

    #[tokio::test]
    async fn verifies_valid_token_and_extracts_thread_and_user() {
        let (key, public) = key_pair(7);
        let verifier = ThreadTokenVerifier::pinned(HashMap::from([("kid-1".to_owned(), public)]));
        let token = sign(&key, "kid-1", valid_claims("thread-1", "user-1"));
        assert!(verifier.looks_like_thread_token(&token));
        let verified = verifier.verify(&token).await.unwrap();
        assert_eq!(
            verified,
            VerifiedThreadToken {
                thread_id: "thread-1".to_owned(),
                user_id: "user-1".to_owned(),
            }
        );
    }

    #[tokio::test]
    async fn rejects_expired_wrong_issuer_bad_signature_and_missing_claims() {
        let (key, public) = key_pair(7);
        let (other_key, _) = key_pair(9);
        let verifier = ThreadTokenVerifier::pinned(HashMap::from([("kid-1".to_owned(), public)]));
        let now = chrono::Utc::now().timestamp();

        let cases = [
            sign(&other_key, "kid-1", valid_claims("t", "u")),
            sign(&key, "kid-unknown", valid_claims("t", "u")),
            sign(
                &key,
                "kid-1",
                json!({"iss": CYBION_ISSUER, "sub": "t", "user_id": "u", "exp": now - 1}),
            ),
            sign(
                &key,
                "kid-1",
                json!({"iss": "https://evil.example", "sub": "t", "user_id": "u", "exp": now + 60}),
            ),
            sign(
                &key,
                "kid-1",
                json!({"iss": CYBION_ISSUER, "user_id": "u", "exp": now + 60}),
            ),
            sign(
                &key,
                "kid-1",
                json!({"iss": CYBION_ISSUER, "sub": "t", "exp": now + 60}),
            ),
            sign(
                &key,
                "kid-1",
                json!({"iss": CYBION_ISSUER, "sub": "t", "user_id": "u", "nbf": now + 60, "exp": now + 120}),
            ),
        ];

        for token in cases {
            assert_eq!(
                verifier.verify(&token).await.unwrap_err().status,
                axum::http::StatusCode::UNAUTHORIZED
            );
        }
    }

    #[tokio::test]
    async fn fetches_jwks_lazily_and_caches_keys() {
        let (key, public) = key_pair(11);
        let jwks = json!({
            "keys": [{
                "kid": "k1",
                "kty": "OKP",
                "crv": "Ed25519",
                "alg": "EdDSA",
                "use": "sig",
                "x": URL_SAFE_NO_PAD.encode(public),
            }]
        });
        let app = Router::new().route(
            "/.well-known/jwks.json",
            get(move || {
                let doc = jwks.clone();
                async move { axum::Json(doc) }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let verifier = ThreadTokenVerifier::with_jwks_url(
            CYBION_ISSUER,
            format!("http://{addr}/.well-known/jwks.json"),
        );
        let token = sign(&key, "k1", valid_claims("thread-99", "user-42"));
        let verified = verifier.verify(&token).await.unwrap();
        assert_eq!(verified.thread_id, "thread-99");
        assert_eq!(verified.user_id, "user-42");
    }

    #[test]
    fn scope_table_maps_every_endpoint_and_denies_control_planes() {
        assert_eq!(required_scope(&Method::GET, "/api/me"), RequiredScope::Any);
        assert_eq!(
            required_scope(&Method::GET, "/api/conversations"),
            RequiredScope::Scope(SCOPE_MESSAGES_READ)
        );
        assert_eq!(
            required_scope(&Method::GET, "/api/conversations/c1/messages"),
            RequiredScope::Scope(SCOPE_MESSAGES_READ)
        );
        assert_eq!(
            required_scope(&Method::POST, "/api/conversations/c1/messages"),
            RequiredScope::Scope(SCOPE_MESSAGES_WRITE)
        );
        assert_eq!(
            required_scope(&Method::POST, "/api/conversations/direct/alice"),
            RequiredScope::Scope(SCOPE_MESSAGES_WRITE)
        );
        assert_eq!(
            required_scope(&Method::POST, "/api/attachments"),
            RequiredScope::Scope(SCOPE_MESSAGES_WRITE)
        );
        assert_eq!(
            required_scope(&Method::GET, "/api/users/search"),
            RequiredScope::Scope(SCOPE_DIRECTORY_READ)
        );
        assert_eq!(
            required_scope(&Method::POST, "/api/conversations"),
            RequiredScope::Scope(SCOPE_CONVERSATIONS_MANAGE)
        );
        assert_eq!(
            required_scope(&Method::PUT, "/api/profile"),
            RequiredScope::Scope(SCOPE_PROFILE_WRITE)
        );

        for (method, path) in [
            (Method::GET, "/api/settings/cybion-thread-token"),
            (Method::PUT, "/api/settings/cybion-thread-token"),
            (Method::GET, "/api/user-api-keys"),
            (Method::POST, "/api/user-api-keys"),
            (Method::DELETE, "/api/user-api-keys/k1"),
            (Method::GET, "/api/bots"),
            (Method::POST, "/api/bots"),
            (Method::GET, "/api/settings/bark"),
            (Method::GET, "/api/admin/resources"),
        ] {
            assert_eq!(
                required_scope(&method, path),
                RequiredScope::Denied,
                "{method} {path} must be denied"
            );
        }
    }

    #[test]
    fn agent_guide_includes_origin_issuer_and_all_scopes() {
        let md = render_agent_guide("https://linkit.example.com/", CYBION_ISSUER);
        assert!(md.contains("https://linkit.example.com/api/conversations"));
        assert!(md.contains("https://linkit.example.com/#/settings/cybion"));
        assert!(md.contains(CYBION_ISSUER));
        for scope in ALL_SCOPES {
            assert!(md.contains(scope), "guide missing scope {scope}");
        }
    }
}
