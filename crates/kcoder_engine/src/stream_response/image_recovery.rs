//! A size rejection is not a token-window failure. Only retry when the same
//! logical input can be sent with smaller static user image copies.
use crate::attempt_diagnostic_requests::AttemptDiagnosticRequests;
use crate::recovery_deadline::RecoveryDeadline;
use crate::retry_policy::{HttpDiagnosis, HttpRecoveryAction, http_recovery_action};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use kcoder_api::ApiErrorKind;
use kcoder_types::{ContentBlock, ImageSource, Message, MessagesRequest};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use tokio_util::sync::CancellationToken;

type Copies = HashMap<[u8; 32], ImageSource>;

#[derive(Default)]
pub(super) struct ImageRecovery {
    attempted: bool,
    copies: Copies,
}

fn key(source: &ImageSource) -> [u8; 32] {
    Sha256::new()
        .chain_update(&source.media_type)
        .chain_update([0])
        .chain_update(&source.data)
        .finalize()
        .into()
}

fn eligible(request: &MessagesRequest) -> impl Iterator<Item = (usize, usize, &ImageSource)> {
    request
        .messages
        .iter()
        .enumerate()
        .flat_map(|(row, message)| {
            // Never rescale screenshots in tool results: desktop coordinates are
            // relative to the exact observed frame. Do not touch signed responses.
            let blocks = match message {
                Message::User {
                    content,
                    agent_message: None,
                    ..
                } => content.as_slice(),
                _ => &[],
            };
            blocks.iter().enumerate().filter_map(move |(index, block)| {
                if let ContentBlock::Image { source } = block
                    && source.source_type == "base64"
                    && matches!(
                        source.media_type.as_str(),
                        "image/jpeg" | "image/png" | "image/webp"
                    )
                    && (32 * 1024..=kcoder_tools::image_input::MAX_BYTES.div_ceil(3) * 4)
                        .contains(&source.data.len())
                {
                    return Some((row, index, source));
                }
                None
            })
        })
}

fn prepare(request: MessagesRequest, cancel: CancellationToken) -> Copies {
    let mut copies = Copies::new();
    let count = eligible(&request).count();
    if count == 0 || count > 24 {
        return copies;
    }
    let target = (1024 * 1024 / count).clamp(128 * 1024, 512 * 1024);
    let mut remaining = 64 * 1024 * 1024usize;
    for (_, _, source) in eligible(&request) {
        if cancel.is_cancelled() || source.data.len() > remaining {
            break;
        }
        remaining -= source.data.len();
        let hash = key(source);
        if copies.contains_key(&hash) {
            continue;
        }
        let Ok(bytes) = STANDARD.decode(&source.data) else {
            continue;
        };
        let Some((mime, smaller)) =
            kcoder_tools::image_input::smaller_static_copy(&bytes, &source.media_type, target)
        else {
            continue;
        };
        copies.insert(hash, ImageSource::base64(mime, STANDARD.encode(smaller)));
    }
    copies
}

impl ImageRecovery {
    /// Reuse the same copies for later tool rounds within this user turn only.
    pub(super) fn apply(&self, mut request: MessagesRequest) -> MessagesRequest {
        if self.copies.is_empty() {
            return request;
        }
        let updates = eligible(&request)
            .filter_map(|(row, index, source)| {
                self.copies.get(&key(source)).map(|copy| (row, index, copy))
            })
            .collect::<Vec<_>>();
        for (row, index, copy) in updates {
            if let Some(Message::User { content, .. }) = request.messages.get_mut(row) {
                content[index] = ContentBlock::Image {
                    source: copy.clone(),
                };
            }
        }
        request
    }

    pub(super) async fn reduce(
        &mut self,
        error: &ApiErrorKind,
        requests: &mut AttemptDiagnosticRequests,
        cancel: CancellationToken,
        deadline: RecoveryDeadline,
    ) -> bool {
        if self.attempted
            || !matches!(error, ApiErrorKind::Http { metadata, .. } if metadata.status == 413)
            || http_recovery_action(error)
                != Some(HttpRecoveryAction::NeedsHuman(
                    HttpDiagnosis::RequestParameters,
                ))
        {
            return false;
        }
        let request = requests.select(false).request().clone();
        if eligible(&request).next().is_none() {
            return false;
        }
        self.attempted = true;
        let worker = cancel.child_token();
        let _guard = worker.clone().drop_guard();
        let input = request.clone();
        self.copies = tokio::select! {
            biased;
            _ = cancel.cancelled() => return false,
            _ = deadline.elapsed() => return false,
            copies = tokio::task::spawn_blocking(move || prepare(input, worker)) => copies.unwrap_or_default(),
        };
        if self.copies.is_empty() {
            return false;
        }
        *requests = AttemptDiagnosticRequests::new(self.apply(request));
        true
    }
}
