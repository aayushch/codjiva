//! API-key mode for a folder on a remote machine.
//!
//! The agent loop (`backend`) runs where the code is, because it reads and
//! writes files all the time. The user's key stays on the user's own computer.
//! So the loop has a provider that calls no model itself: [`RelayProvider`]
//! passes each request on to the user's computer. There [`Relay`] sends it
//! with the real provider and the key, and the reply goes back.
//!
//! The transcript of a conversation is kept on the user's computer, by the
//! conversation of the real provider. The system prompt and the tools
//! therefore cross the connection only once.

use crate::agents::api::provider::{
    cancelled, Conversation, Price, Provider, Reply, UserPart,
};
use crate::agents::api::tools::ToolSpec;
use crate::agents::AgentInfo;
use crate::error::{AppError, Result};
use crate::jobs::new_job_id;
use crate::settings::Effort;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio_util::sync::CancellationToken;

/// An API provider the user has set up, as the remote machine needs to know
/// it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfferedProvider {
    pub info: AgentInfo,
    pub price: Option<Price>,
}

/// What a conversation starts with.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Start {
    system: String,
    tools: Vec<ToolSpec>,
    effort: Option<Effort>,
}

/// One request to a model.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelRequest {
    /// The id of the provider, as `catalog::spec` knows it.
    pub provider: String,
    conversation: String,
    /// Set in the first request of a conversation.
    start: Option<Start>,
    input: Vec<UserPart>,
}

/// Passes requests on to the user's computer.
#[async_trait]
pub trait Caller: Send + Sync {
    async fn call(&self, request: ModelRequest) -> Result<Reply>;
    /// The conversation is over. Its transcript is not needed any more.
    fn forget(&self, conversation: String);
}

/// The provider of the agent loop on the remote machine.
pub struct RelayProvider {
    pub offered: OfferedProvider,
    pub caller: Arc<dyn Caller>,
}

struct RelayConversation {
    provider: String,
    id: String,
    /// What the conversation starts with, until a request has been answered.
    start: Option<Start>,
    caller: Arc<dyn Caller>,
}

impl Provider for RelayProvider {
    fn start(
        &self,
        system: String,
        tools: Vec<ToolSpec>,
        effort: Option<Effort>,
    ) -> Box<dyn Conversation> {
        Box::new(RelayConversation {
            provider: self.offered.info.id.clone(),
            id: new_job_id(),
            start: Some(Start {
                system,
                tools,
                effort,
            }),
            caller: Arc::clone(&self.caller),
        })
    }

    fn price(&self) -> Option<Price> {
        self.offered.price
    }
}

#[async_trait]
impl Conversation for RelayConversation {
    async fn send(
        &mut self,
        input: Vec<UserPart>,
        cancel: &CancellationToken,
    ) -> Result<Reply> {
        let request = ModelRequest {
            provider: self.provider.clone(),
            conversation: self.id.clone(),
            start: self.start.clone(),
            input,
        };
        let reply = tokio::select! {
            // Work that was stopped sends no request, which would cost the
            // user money.
            biased;
            _ = cancel.cancelled() => return Err(cancelled()),
            reply = self.caller.call(request) => reply?,
        };
        self.start = None;
        Ok(reply)
    }
}

impl Drop for RelayConversation {
    fn drop(&mut self) {
        self.caller.forget(self.id.clone());
    }
}

/// The conversations of the remote machines, on the user's computer.
#[derive(Default)]
pub struct Relay {
    conversations: Mutex<HashMap<String, Box<dyn Conversation>>>,
}

impl Relay {
    fn conversations(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, Box<dyn Conversation>>> {
        self.conversations
            .lock()
            .expect("the conversations lock is not poisoned")
    }

    /// Sends `request` with `provider`, which has the user's key.
    pub async fn answer(
        &self,
        request: ModelRequest,
        provider: &dyn Provider,
    ) -> Result<Reply> {
        let known = self.conversations().remove(&request.conversation);
        let mut conversation = match (known, request.start) {
            (Some(known), _) => known,
            (None, Some(start)) => {
                provider.start(start.system, start.tools, start.effort)
            }
            (None, None) => {
                return Err(AppError::new(
                    "conversation_gone",
                    "The conversation with the model is gone, because the \
                     app was started again.",
                ))
            }
        };
        let never = CancellationToken::new();
        let reply = conversation.send(request.input, &never).await;
        self.conversations()
            .insert(request.conversation, conversation);
        reply
    }

    pub fn forget(&self, conversation: &str) {
        self.conversations().remove(conversation);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::api::provider::{StopReason, ToolCall, Usage};

    /// Answers with how many parts it was sent so far, and with the system
    /// prompt.
    struct Counting {
        system: String,
        parts: usize,
    }

    #[async_trait]
    impl Conversation for Counting {
        async fn send(
            &mut self,
            input: Vec<UserPart>,
            _cancel: &CancellationToken,
        ) -> Result<Reply> {
            self.parts += input.len();
            Ok(Reply {
                text: format!("{} {}", self.system, self.parts),
                tool_calls: vec![ToolCall {
                    id: "1".into(),
                    name: "read_file".into(),
                    input: Err("cut off".into()),
                }],
                stop: StopReason::ToolUse,
                usage: Usage::default(),
                model: None,
            })
        }
    }

    struct Real;

    impl Provider for Real {
        fn start(
            &self,
            system: String,
            tools: Vec<ToolSpec>,
            _effort: Option<Effort>,
        ) -> Box<dyn Conversation> {
            assert_eq!(tools[0].name, "read_file");
            Box::new(Counting { system, parts: 0 })
        }
        fn price(&self) -> Option<Price> {
            None
        }
    }

    /// Carries every request and reply over as JSON, as the connection does.
    #[derive(Default)]
    struct Wire {
        relay: Relay,
        starts: Mutex<usize>,
    }

    #[async_trait]
    impl Caller for Wire {
        async fn call(&self, request: ModelRequest) -> Result<Reply> {
            let json = serde_json::to_string(&request).unwrap();
            let request: ModelRequest = serde_json::from_str(&json).unwrap();
            if request.start.is_some() {
                *self.starts.lock().unwrap() += 1;
            }
            let reply = self.relay.answer(request, &Real).await?;
            let json = serde_json::to_string(&reply).unwrap();
            Ok(serde_json::from_str(&json).unwrap())
        }
        fn forget(&self, conversation: String) {
            self.relay.forget(&conversation);
        }
    }

    #[tokio::test]
    async fn a_conversation_goes_on_and_starts_only_once() {
        let info = serde_json::json!({
            "id": "openai", "name": "OpenAI", "kind": "api", "path": null,
            "version": null, "ok": true, "note": "", "supportsResume": true,
            "verified": true,
        });
        let wire = Arc::new(Wire::default());
        let provider = RelayProvider {
            offered: OfferedProvider {
                info: serde_json::from_value(info).unwrap(),
                price: None,
            },
            caller: Arc::clone(&wire) as Arc<dyn Caller>,
        };
        let tool = ToolSpec {
            name: "read_file".into(),
            description: String::new(),
            input_schema: serde_json::json!({}),
        };
        let mut talk = provider.start("prompt".into(), vec![tool], None);
        let cancel = CancellationToken::new();
        let say = || vec![UserPart::Text("a".into())];
        let first = talk.send(say(), &cancel).await.unwrap();
        assert_eq!(first.text, "prompt 1");
        assert_eq!(first.tool_calls[0].input, Err("cut off".into()));
        assert_eq!(talk.send(say(), &cancel).await.unwrap().text, "prompt 2");
        assert_eq!(*wire.starts.lock().unwrap(), 1);

        cancel.cancel();
        let error = talk.send(say(), &cancel).await.unwrap_err();
        assert_eq!(error.code, "cancelled");
        drop(talk);
        assert!(wire.relay.conversations().is_empty());
    }
}
