use std::sync::Arc;

use auth_mini_axum::{AuthMiniError, AuthMiniLayer, AuthMiniPrincipal, JwksCachePolicy};
use axum::{
    extract::{Request, State},
    http::Method,
    middleware::Next,
    response::{IntoResponse, Response},
};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use tokio::sync::RwLock;

use crate::{AppError, AppState};

#[derive(Clone, Debug)]
pub struct UserIdentity {
    pub id: String,
}

#[derive(Clone)]
pub struct AuthManager {
    layers: Arc<RwLock<Vec<AuthMiniLayer>>>,
}

impl Default for AuthManager {
    fn default() -> Self {
        Self {
            layers: Arc::new(RwLock::new(Vec::new())),
        }
    }
}

impl AuthManager {
    pub async fn configure(&self, issuer: &str, audiences: &[String]) -> Result<(), AppError> {
        let mut layers = Vec::with_capacity(audiences.len());
        for audience in audiences {
            layers.push(
                AuthMiniLayer::from_issuer(issuer, audience, JwksCachePolicy::default())
                    .await
                    .map_err(auth_error)?,
            );
        }
        *self.layers.write().await = layers;
        Ok(())
    }

    async fn layers(&self) -> Result<Vec<AuthMiniLayer>, AppError> {
        let layers = self.layers.read().await.clone();
        (!layers.is_empty())
            .then_some(layers)
            .ok_or_else(|| AppError::unavailable("Linkit setup is not complete"))
    }
}

fn auth_error(error: AuthMiniError) -> AppError {
    match error {
        AuthMiniError::JwksUnavailable => AppError::unavailable("Auth Mini JWKS is unavailable"),
        AuthMiniError::InvalidIssuer => AppError::bad_request("Auth Mini issuer is not valid"),
        AuthMiniError::InvalidToken => AppError::unauthorized("invalid or expired bearer token"),
    }
}

pub async fn authenticate(
    State(state): State<AppState>,
    mut request: Request,
    next: Next,
) -> Response {
    let token = match bearer_token(request.headers()) {
        Some(token) => token,
        None => return AppError::unauthorized("invalid or expired bearer token").into_response(),
    };
    let identity = if token.starts_with("sk-") {
        let bot_id = sqlx::query_scalar(
            "SELECT b.id FROM bots b JOIN users u ON u.id=b.id WHERE b.token_hash=? AND u.type='bot'",
        )
        .bind(token_hash(token))
        .fetch_optional(&state.db)
        .await;
        let bot_id: Option<String> = match bot_id {
            Ok(value) => value,
            Err(error) => return AppError::from(error).into_response(),
        };
        let Some(id) = bot_id else {
            return AppError::unauthorized("invalid or expired bearer token").into_response();
        };
        UserIdentity { id }
    } else if token.starts_with("uk-") {
        let user_id = sqlx::query_scalar(
            "SELECT k.user_id FROM user_api_keys k JOIN users u ON u.id=k.user_id WHERE k.token_hash=? AND u.type='human'",
        )
        .bind(token_hash(token))
        .fetch_optional(&state.db)
        .await;
        let user_id: Option<String> = match user_id {
            Ok(value) => value,
            Err(error) => return AppError::from(error).into_response(),
        };
        let Some(id) = user_id else {
            return AppError::unauthorized("invalid or expired bearer token").into_response();
        };
        UserIdentity { id }
    } else if state.thread_tokens.looks_like_thread_token(token) {
        if has_act_as(request.uri().query()) {
            return AppError::forbidden("Cybion thread tokens cannot use act_as").into_response();
        }
        let verified = match state.thread_tokens.verify(token).await {
            Ok(verified) => verified,
            Err(error) => return error.into_response(),
        };
        if let Err(error) = crate::thread_tokens::authorize(
            &state.db,
            &verified.user_id,
            request.method(),
            request.uri().path(),
        )
        .await
        {
            return error.into_response();
        }
        request.extensions_mut().insert(UserIdentity {
            id: verified.user_id,
        });
        return next.run(request).await;
    } else {
        let layers = match state.auth.layers().await {
            Ok(layers) => layers,
            Err(error) => return error.into_response(),
        };
        let mut jwks_unavailable = false;
        let mut principal = None;
        for layer in layers {
            match layer.verifier().verify(token).await {
                Ok(value) => {
                    principal = Some(value);
                    break;
                }
                Err(AuthMiniError::JwksUnavailable) => jwks_unavailable = true,
                Err(AuthMiniError::InvalidIssuer | AuthMiniError::InvalidToken) => {}
            }
        }
        let principal: AuthMiniPrincipal = match principal {
            Some(value) => value,
            None if jwks_unavailable => {
                return AppError::unavailable("Auth Mini JWKS is unavailable").into_response();
            }
            None => {
                return AppError::unauthorized("invalid or expired bearer token").into_response();
            }
        };
        let identity = UserIdentity {
            id: principal.subject,
        };
        if let Err(error) = crate::accounts::ensure(&state.db, &identity.id).await {
            return error.into_response();
        }
        identity
    };
    let identity =
        match resolve_act_as(&state.db, identity, request.method(), request.uri().query()).await {
            Ok(identity) => identity,
            Err(error) => return error.into_response(),
        };
    request.extensions_mut().insert(identity);
    next.run(request).await
}

// A Bot owner reads the Bot's conversations with their own credentials by naming
// the Bot in `act_as`; the read authorization is exactly the Bot's own membership.
// Writes stay Bot-token only, so a switched identity never mutates Bot data.
async fn resolve_act_as(
    db: &SqlitePool,
    identity: UserIdentity,
    method: &Method,
    query: Option<&str>,
) -> Result<UserIdentity, AppError> {
    let Some(bot_id) = url::form_urlencoded::parse(query.unwrap_or_default().as_bytes())
        .find(|(key, _)| key == "act_as")
        .map(|(_, value)| value.into_owned())
    else {
        return Ok(identity);
    };
    if method != Method::GET {
        return Err(AppError::forbidden(
            "act_as is only available for read-only requests",
        ));
    }
    let owned: Option<i64> = sqlx::query_scalar(
        "SELECT 1 FROM bots b JOIN users u ON u.id=b.id WHERE b.id=? AND b.owner_user_id=? AND u.type='bot'",
    )
    .bind(&bot_id)
    .bind(&identity.id)
    .fetch_optional(db)
    .await?;
    if owned.is_none() {
        return Err(AppError::forbidden(
            "act_as must name a bot owned by the authenticated user",
        ));
    }
    Ok(UserIdentity { id: bot_id })
}

fn has_act_as(query: Option<&str>) -> bool {
    url::form_urlencoded::parse(query.unwrap_or_default().as_bytes())
        .any(|(key, _)| key == "act_as")
}

pub(crate) fn token_hash(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}

fn bearer_token(headers: &axum::http::HeaderMap) -> Option<&str> {
    headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
        .filter(|token| !token.is_empty())
}

#[cfg(test)]
mod tests {
    use axum::{
        Router,
        body::Body,
        http::{Request, StatusCode},
        routing::get,
    };
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use http_body_util::BodyExt;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use serde_json::{Value, json};
    use tower::ServiceExt;
    use uuid::Uuid;

    use super::*;

    async fn issuer_fixture() -> (AppState, Ed25519KeyPair, String) {
        let key = Ed25519KeyPair::from_seed_unchecked(&[42; 32]).unwrap();
        let jwks = json!({"keys": [{"kid":"test-key","kty":"OKP","crv":"Ed25519","alg":"EdDSA","use":"sig","x":URL_SAFE_NO_PAD.encode(key.public_key().as_ref())}]});
        let server = Router::new().route(
            "/jwks",
            get(move || {
                let document = jwks.clone();
                async move { axum::Json(document) }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let issuer = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            axum::serve(listener, server).await.unwrap();
        });
        let state = crate::tests::test_state(crate::db::connect_memory().await.unwrap());
        state
            .auth
            .configure(&issuer, &["linkit.example.com".to_owned()])
            .await
            .unwrap();
        (state, key, issuer)
    }

    fn claims(issuer: &str, id: &str) -> Value {
        let now = chrono::Utc::now().timestamp();
        json!({"iss":issuer,"aud":"linkit.example.com","sub":id,"sid":"test-session","typ":"access","amr":["ed25519"],"iat":now,"exp":now+300})
    }

    fn token(key: &Ed25519KeyPair, claims: Value) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","kid":"test-key"}"#);
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap());
        let message = format!("{header}.{payload}");
        format!(
            "{message}.{}",
            URL_SAFE_NO_PAD.encode(key.sign(message.as_bytes()).as_ref())
        )
    }

    async fn call(state: AppState, path: &str, token: &str) -> Response {
        crate::router(state)
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(axum::http::header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    async fn json_body(response: Response) -> Value {
        serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap()
    }

    #[tokio::test]
    async fn any_protected_api_provisions_the_verified_subject_without_a_registration_call() {
        let (state, key, issuer) = issuer_fixture().await;
        let id = "550e8400-e29b-41d4-a716-446655440000";
        let jwt = token(&key, claims(&issuer, id));
        let response = call(state.clone(), "/api/users", &jwt).await;
        assert_eq!(response.status(), StatusCode::OK);
        let directory = json_body(response).await;
        assert_eq!(directory.as_array().unwrap().len(), 1);
        assert_eq!(directory[0]["user_id"], id);
        assert!(
            directory[0]["username"]
                .as_str()
                .unwrap()
                .starts_with("user_")
        );
        let me = json_body(call(state.clone(), "/api/me", &jwt).await).await;
        assert_eq!(me["profile"]["username"], directory[0]["username"]);
        assert_eq!(me["profile"]["intro"], "");
        assert!(me["profile"]["avatar_attachment_id"].is_null());
        assert_eq!(me["root"], false);
        sqlx::query(
            "UPDATE profiles SET username='Edited',intro='Keep me',updated_at=123 WHERE user_id=?",
        )
        .bind(id)
        .execute(&state.db)
        .await
        .unwrap();
        let me = json_body(call(state.clone(), "/api/me", &jwt).await).await;
        assert_eq!(me["profile"]["username"], "Edited");
        assert_eq!(me["profile"]["updated_at"], 123);
        // Existing users without a profile are repaired on their next authenticated request too.
        sqlx::query("DELETE FROM profiles WHERE user_id=?")
            .bind(id)
            .execute(&state.db)
            .await
            .unwrap();
        let response = call(state.clone(), "/api/conversations", &jwt).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(
            crate::profile_for_user(&state.db, id)
                .await
                .unwrap()
                .is_some()
        );
    }

    #[tokio::test]
    async fn setup_provisions_the_verified_root_profile() {
        let (state, key, issuer) = issuer_fixture().await;
        let id = "550e8400-e29b-41d4-a716-446655440000";
        let jwt = token(&key, claims(&issuer, id));
        let response = crate::router(state.clone()).oneshot(Request::builder().method("POST").uri("/api/setup")
            .header(axum::http::header::AUTHORIZATION, format!("Bearer {jwt}"))
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"root_user_id":id,"auth_issuer":issuer,"auth_audience":"linkit.example.com","public_origin":"https://linkit.example.com"}).to_string())).unwrap()).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let me = json_body(call(state.clone(), "/api/me", &jwt).await).await;
        assert_eq!(me["root"], true);
        assert_eq!(me["profile"]["user_id"], id);
        assert!(
            me["profile"]["username"]
                .as_str()
                .unwrap()
                .starts_with("user_")
        );
    }

    #[tokio::test]
    async fn invalid_jwts_never_provision_accounts_and_valid_jwts_do_not_bypass_authorization() {
        let (state, key, issuer) = issuer_fixture().await;
        let id = "unregistered";
        let valid = claims(&issuer, id);
        let mut expired = valid.clone();
        expired["iat"] = json!(chrono::Utc::now().timestamp() - 500);
        expired["exp"] = json!(chrono::Utc::now().timestamp() - 100);
        let mut wrong_issuer = valid.clone();
        wrong_issuer["iss"] = json!("https://untrusted.example.com");
        let mut wrong_audience = valid.clone();
        wrong_audience["aud"] = json!("other.example.com");
        let other_key = Ed25519KeyPair::from_seed_unchecked(&[43; 32]).unwrap();
        for invalid in [
            String::new(),
            "not-a-jwt".to_owned(),
            token(&key, expired),
            token(&key, wrong_issuer),
            token(&key, wrong_audience),
            token(&other_key, valid.clone()),
        ] {
            assert_eq!(
                call(state.clone(), "/api/me", &invalid).await.status(),
                StatusCode::UNAUTHORIZED
            );
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
                .fetch_one(&state.db)
                .await
                .unwrap();
            assert_eq!(count, 0);
        }
        let response = call(state.clone(), "/api/admin/resources", &token(&key, valid)).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(
            crate::profile_for_user(&state.db, id)
                .await
                .unwrap()
                .is_some()
        );
    }

    #[tokio::test]
    async fn a_valid_jwt_cannot_take_over_a_bot_and_provisioning_errors_stop_the_request() {
        let (state, key, issuer) = issuer_fixture().await;
        sqlx::query("INSERT INTO users(id,type,created_at) VALUES('bot','bot',1)")
            .execute(&state.db)
            .await
            .unwrap();
        let response = call(
            state.clone(),
            "/api/me",
            &token(&key, claims(&issuer, "bot")),
        )
        .await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert!(
            crate::profile_for_user(&state.db, "bot")
                .await
                .unwrap()
                .is_none()
        );
        sqlx::query("CREATE TRIGGER fail_profile BEFORE INSERT ON profiles BEGIN SELECT RAISE(ABORT, 'test failure'); END").execute(&state.db).await.unwrap();
        let response = call(
            state.clone(),
            "/api/conversations",
            &token(&key, claims(&issuer, "new-user")),
        )
        .await;
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE id='new-user'")
            .fetch_one(&state.db)
            .await
            .unwrap();
        assert_eq!(count, 0);
    }

    #[tokio::test]
    async fn act_as_lets_a_bot_owner_read_the_bots_conversations_and_attachments() {
        let (mut state, key, issuer) = issuer_fixture().await;
        let owner = "550e8400-e29b-41d4-a716-446655440000";
        let jwt = token(&key, claims(&issuer, owner));
        sqlx::query(
            "INSERT INTO users(id,type,created_at) VALUES(?,'human',0),('bot','bot',0),('investor','human',0)",
        )
        .bind(owner)
        .execute(&state.db)
        .await
        .unwrap();
        sqlx::query("INSERT INTO bots(id,owner_user_id,name,token_prefix,token_hash,created_at,updated_at) VALUES('bot',?,'Fund Bot','sk-fund','',0,0)")
            .bind(owner)
            .execute(&state.db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO conversations(id,kind,title,created_by,created_at) VALUES('group','group','Fund investors','bot',0)")
            .execute(&state.db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO conversation_members(conversation_id,user_id,role,joined_at) VALUES('group','bot','owner',0),('group','investor','member',0)")
            .execute(&state.db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO messages(id,conversation_id,sender_kind,sender_id,body,created_at,sequence,urgent) VALUES('m1','group','bot','bot','Welcome',1,1,0)")
            .execute(&state.db)
            .await
            .unwrap();
        let uploads = std::env::temp_dir().join(Uuid::new_v4().to_string());
        std::fs::create_dir(&uploads).unwrap();
        std::fs::write(uploads.join("investor-file"), [5_u8]).unwrap();
        sqlx::query("INSERT INTO attachments(id,owner_user_id,message_id,file_name,media_type,byte_size,storage_name,created_at) VALUES('a1','investor','m1','chart.png','image/png',1,'investor-file',0)")
            .execute(&state.db)
            .await
            .unwrap();
        state.uploads = Arc::new(uploads.clone());

        // The owner is not a member, so their own conversation view stays empty.
        let own = call(state.clone(), "/api/conversations", &jwt).await;
        assert_eq!(own.status(), StatusCode::OK);
        assert_eq!(json_body(own).await.as_array().unwrap().len(), 0);

        // act_as reads the Bot's conversation list, detail and messages.
        let listed = call(state.clone(), "/api/conversations?act_as=bot", &jwt).await;
        assert_eq!(listed.status(), StatusCode::OK);
        let listed = json_body(listed).await;
        assert_eq!(listed[0]["id"], "group");
        assert_eq!(listed[0]["title"], "Fund investors");

        let detail = call(state.clone(), "/api/conversations/group?act_as=bot", &jwt).await;
        assert_eq!(detail.status(), StatusCode::OK);
        assert_eq!(
            json_body(detail).await["members"].as_array().unwrap().len(),
            2
        );

        let messages = call(
            state.clone(),
            "/api/conversations/group/messages?act_as=bot",
            &jwt,
        )
        .await;
        assert_eq!(messages.status(), StatusCode::OK);
        let messages = json_body(messages).await;
        assert_eq!(messages["messages"][0]["body"], "Welcome");
        assert_eq!(messages["messages"][0]["sender_kind"], "bot");

        // Attachments inside the Bot's conversations stay readable through act_as.
        let denied = call(state.clone(), "/api/attachments/a1/content", &jwt).await;
        assert_eq!(denied.status(), StatusCode::NOT_FOUND);
        let allowed = call(
            state.clone(),
            "/api/attachments/a1/content?act_as=bot",
            &jwt,
        )
        .await;
        assert_eq!(allowed.status(), StatusCode::OK);
        assert_eq!(
            allowed
                .into_body()
                .collect()
                .await
                .unwrap()
                .to_bytes()
                .as_ref(),
            [5_u8]
        );

        std::fs::remove_dir_all(uploads).unwrap();
    }

    #[tokio::test]
    async fn act_as_rejects_bots_the_caller_does_not_own_and_write_requests() {
        let (state, key, issuer) = issuer_fixture().await;
        let owner = "owner";
        let jwt = token(&key, claims(&issuer, owner));
        sqlx::query("INSERT INTO users(id,type,created_at) VALUES('bot','bot',0),('peer','human',0),('own-bot','bot',0),(?,'human',0)")
            .bind(owner)
            .execute(&state.db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO bots(id,owner_user_id,name,token_prefix,token_hash,created_at,updated_at) VALUES('bot','peer','Foreign Bot','sk-x','hash-bot',0,0),('own-bot',?,'Own Bot','sk-y','hash-own-bot',0,0)")
            .bind(owner)
            .execute(&state.db)
            .await
            .unwrap();

        let unowned = call(state.clone(), "/api/conversations?act_as=bot", &jwt).await;
        assert_eq!(unowned.status(), StatusCode::FORBIDDEN);
        let human = call(state.clone(), "/api/conversations?act_as=owner", &jwt).await;
        assert_eq!(human.status(), StatusCode::FORBIDDEN);
        let missing = call(state.clone(), "/api/conversations?act_as=missing", &jwt).await;
        assert_eq!(missing.status(), StatusCode::FORBIDDEN);

        // The switch is read-only: even an owned Bot rejects writes.
        let response = crate::router(state.clone())
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/conversations?act_as=own-bot")
                    .header(axum::http::header::AUTHORIZATION, format!("Bearer {jwt}"))
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"title":"Group","user_ids":[]}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let conversations: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM conversations")
            .fetch_one(&state.db)
            .await
            .unwrap();
        assert_eq!(conversations, 0);

        // A Bot token cannot switch into another Bot's view either.
        let bot_token = "sk-own-bot-token";
        sqlx::query("UPDATE bots SET token_hash=? WHERE id='own-bot'")
            .bind(token_hash(bot_token))
            .execute(&state.db)
            .await
            .unwrap();
        let switched = call(state.clone(), "/api/conversations?act_as=bot", bot_token).await;
        assert_eq!(switched.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn user_api_keys_authenticate_as_their_creating_human_only() {
        let state = crate::tests::test_state(crate::db::connect_memory().await.unwrap());
        let alice_key = "uk-alice-scripts";
        sqlx::query(
            "INSERT INTO users(id,type,created_at) VALUES('alice','human',0),('bot','bot',0)",
        )
        .execute(&state.db)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO profiles(user_id,username,intro,updated_at) VALUES('alice','alice','',0)",
        )
        .execute(&state.db)
        .await
        .unwrap();
        sqlx::query("INSERT INTO user_api_keys(id,user_id,name,token_prefix,token_hash,created_at) VALUES('key-alice','alice','Scripts',?,?,0)")
            .bind(&alice_key[..11])
            .bind(token_hash(alice_key))
            .execute(&state.db)
            .await
            .unwrap();
        let bot_key = "uk-bot-probe";
        sqlx::query("INSERT INTO user_api_keys(id,user_id,name,token_prefix,token_hash,created_at) VALUES('key-bot','bot','Probe',?,?,0)")
            .bind(&bot_key[..11])
            .bind(token_hash(bot_key))
            .execute(&state.db)
            .await
            .unwrap();

        let response = call(state.clone(), "/api/me", alice_key).await;
        assert_eq!(response.status(), StatusCode::OK);
        let me = json_body(response).await;
        assert_eq!(me["id"], "alice");
        assert_eq!(me["profile"]["username"], "alice");

        // Unknown keys and keys attached to non-human principals never authenticate,
        // and a rejected key never provisions an account.
        for rejected in ["uk-unknown", bot_key] {
            assert_eq!(
                call(state.clone(), "/api/me", rejected).await.status(),
                StatusCode::UNAUTHORIZED
            );
        }
        let users: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
            .fetch_one(&state.db)
            .await
            .unwrap();
        assert_eq!(users, 2);
    }

    fn cybion_token(key: &Ed25519KeyPair, kid: &str, thread_id: &str, user_id: &str) -> String {
        let now = chrono::Utc::now().timestamp();
        let header =
            URL_SAFE_NO_PAD.encode(json!({"alg": "EdDSA", "kid": kid, "typ": "JWT"}).to_string());
        let payload = URL_SAFE_NO_PAD.encode(
            json!({
                "iss": crate::thread_tokens::CYBION_ISSUER,
                "sub": thread_id,
                "user_id": user_id,
                "iat": now,
                "exp": now + 60,
            })
            .to_string(),
        );
        let message = format!("{header}.{payload}");
        format!(
            "{message}.{}",
            URL_SAFE_NO_PAD.encode(key.sign(message.as_bytes()).as_ref())
        )
    }

    async fn call_with(
        state: AppState,
        method: &str,
        path: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> Response {
        let mut builder = Request::builder().method(method).uri(path);
        if let Some(token) = token {
            builder = builder.header(axum::http::header::AUTHORIZATION, format!("Bearer {token}"));
        }
        let body = if let Some(json_value) = body {
            builder = builder.header(axum::http::header::CONTENT_TYPE, "application/json");
            Body::from(json_value.to_string())
        } else {
            Body::empty()
        };
        crate::router(state)
            .oneshot(builder.body(body).unwrap())
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn cybion_thread_token_respects_user_configured_scopes_and_sends_messages_as_user() {
        let (mut state, auth_key, auth_issuer) = issuer_fixture().await;
        let cybion_key = Ed25519KeyPair::from_seed_unchecked(&[77; 32]).unwrap();
        let cybion_pub: [u8; 32] = cybion_key.public_key().as_ref().try_into().unwrap();
        state.thread_tokens = crate::thread_tokens::ThreadTokenVerifier::pinned(
            std::collections::HashMap::from([("cybion-k1".to_owned(), cybion_pub)]),
        );

        let alice = "550e8400-e29b-41d4-a716-446655440001";
        let bob = "550e8400-e29b-41d4-a716-446655440002";
        sqlx::query("INSERT INTO users(id,type,created_at) VALUES(?,'human',0),(?,'human',0),('bot-1','bot',0)")
            .bind(alice)
            .bind(bob)
            .execute(&state.db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO profiles(user_id,username,intro,updated_at) VALUES(?,'alice','',0),(?,'bob','',0)")
            .bind(alice)
            .bind(bob)
            .execute(&state.db)
            .await
            .unwrap();
        let bot_token = "sk-bot-secret";
        sqlx::query("INSERT INTO bots(id,owner_user_id,name,token_prefix,token_hash,created_at,updated_at) VALUES('bot-1',?,'Helper','sk-bot-sec',?,0,0)")
            .bind(alice)
            .bind(token_hash(bot_token))
            .execute(&state.db)
            .await
            .unwrap();

        let alice_session = token(&auth_key, claims(&auth_issuer, alice));
        let thread_jwt = cybion_token(&cybion_key, "cybion-k1", "thread-abc", alice);

        // Default: no scopes enabled -> all thread token requests are rejected with 403.
        assert_eq!(
            call(state.clone(), "/api/me", &thread_jwt).await.status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            call(state.clone(), "/api/conversations", &thread_jwt)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );

        // An unprovisioned user with a valid thread token is rejected without creating an account.
        let ghost_jwt = cybion_token(&cybion_key, "cybion-k1", "thread-ghost", "ghost-user");
        assert_eq!(
            call(state.clone(), "/api/me", &ghost_jwt).await.status(),
            StatusCode::FORBIDDEN
        );
        let ghost_exists: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE id='ghost-user'")
                .fetch_one(&state.db)
                .await
                .unwrap();
        assert_eq!(ghost_exists, 0);

        // Human user reads default settings (empty scopes) and enables messages:write only.
        let initial = call_with(
            state.clone(),
            "GET",
            "/api/settings/cybion-thread-token",
            Some(&alice_session),
            None,
        )
        .await;
        assert_eq!(initial.status(), StatusCode::OK);
        let initial_body = json_body(initial).await;
        assert_eq!(initial_body["scopes"], json!([]));
        assert_eq!(
            initial_body["issuer"],
            json!(crate::thread_tokens::CYBION_ISSUER)
        );

        // Bot token cannot access or update Cybion thread token settings.
        assert_eq!(
            call_with(
                state.clone(),
                "GET",
                "/api/settings/cybion-thread-token",
                Some(bot_token),
                None,
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );

        // Unknown scope is rejected with 400.
        assert_eq!(
            call_with(
                state.clone(),
                "PUT",
                "/api/settings/cybion-thread-token",
                Some(&alice_session),
                Some(json!({"scopes": ["invalid:scope"]})),
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );

        // Enable messages:write.
        let updated = call_with(
            state.clone(),
            "PUT",
            "/api/settings/cybion-thread-token",
            Some(&alice_session),
            Some(json!({"scopes": ["messages:write"]})),
        )
        .await;
        assert_eq!(updated.status(), StatusCode::OK);
        assert_eq!(
            json_body(updated).await["scopes"],
            json!(["messages:write"])
        );

        // Thread token can check /api/me, open direct conversation, and send a message as Alice.
        let me_res = call(state.clone(), "/api/me", &thread_jwt).await;
        assert_eq!(me_res.status(), StatusCode::OK);
        assert_eq!(json_body(me_res).await["id"], alice);

        let direct = call_with(
            state.clone(),
            "POST",
            "/api/conversations/direct/bob",
            Some(&thread_jwt),
            None,
        )
        .await;
        assert_eq!(direct.status(), StatusCode::OK);
        let conversation_id = json_body(direct).await["id"].as_str().unwrap().to_owned();

        let sent = call_with(
            state.clone(),
            "POST",
            &format!("/api/conversations/{conversation_id}/messages"),
            Some(&thread_jwt),
            Some(json!({"body": "Sent via Cybion thread token", "attachment_ids": [], "urgent": false})),
        )
        .await;
        assert_eq!(sent.status(), StatusCode::OK);
        let sent_body = json_body(sent).await;
        assert_eq!(sent_body["sender_kind"], "user");
        assert_eq!(sent_body["sender_id"], alice);
        assert_eq!(sent_body["body"], "Sent via Cybion thread token");

        // Reading messages or directory is still forbidden without messages:read / directory:read.
        let read_denied = call(
            state.clone(),
            &format!("/api/conversations/{conversation_id}/messages"),
            &thread_jwt,
        )
        .await;
        assert_eq!(read_denied.status(), StatusCode::FORBIDDEN);
        assert!(
            json_body(read_denied).await["error"]["message"]
                .as_str()
                .unwrap()
                .contains("messages:read")
        );
        assert_eq!(
            call(state.clone(), "/api/users/search?query=bob", &thread_jwt)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );

        // Enable all scopes -> reading messages works, but control planes & act_as stay forbidden.
        let all_res = call_with(
            state.clone(),
            "PUT",
            "/api/settings/cybion-thread-token",
            Some(&alice_session),
            Some(json!({"scopes": crate::thread_tokens::ALL_SCOPES})),
        )
        .await;
        assert_eq!(all_res.status(), StatusCode::OK);

        let msgs = call(
            state.clone(),
            &format!("/api/conversations/{conversation_id}/messages"),
            &thread_jwt,
        )
        .await;
        assert_eq!(msgs.status(), StatusCode::OK);
        assert_eq!(
            json_body(msgs).await["messages"].as_array().unwrap().len(),
            1
        );

        // High-privilege control planes and act_as are always denied for thread tokens.
        for (method, path) in [
            ("GET", "/api/settings/cybion-thread-token"),
            ("PUT", "/api/settings/cybion-thread-token"),
            ("GET", "/api/user-api-keys"),
            ("POST", "/api/user-api-keys"),
            ("GET", "/api/bots"),
            ("GET", "/api/settings/bark"),
            ("GET", "/api/admin/resources"),
            ("GET", "/api/conversations?act_as=bot-1"),
        ] {
            assert_eq!(
                call_with(state.clone(), method, path, Some(&thread_jwt), None)
                    .await
                    .status(),
                StatusCode::FORBIDDEN,
                "{method} {path} must be forbidden for thread tokens"
            );
        }
    }

    #[tokio::test]
    async fn well_known_agent_guide_is_public_markdown_and_unknown_well_known_is_404() {
        let state = crate::tests::test_state(crate::db::connect_memory().await.unwrap());
        sqlx::query(
            "UPDATE app_meta SET value='https://linkit.example.com' WHERE key='public_origin'",
        )
        .execute(&state.db)
        .await
        .unwrap();

        let response = call_with(state.clone(), "GET", "/.well-known/agent.md", None, None).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(axum::http::header::CONTENT_TYPE)
                .unwrap(),
            "text/markdown; charset=utf-8"
        );
        let text = String::from_utf8(
            response
                .into_body()
                .collect()
                .await
                .unwrap()
                .to_bytes()
                .to_vec(),
        )
        .unwrap();
        assert!(text.contains("https://linkit.example.com/api/conversations"));
        assert!(text.contains("create_thread_token"));
        assert!(text.contains("messages:write"));
        assert!(text.contains("messages:read"));

        let missing = call_with(state, "GET", "/.well-known/unknown.txt", None, None).await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    }
}
