use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use kcoder_types::ImageSource;

#[derive(Debug, Default)]
struct SizeLimitedProvider {
    seen: Mutex<Vec<MessagesRequest>>,
    published: bool,
    reject_again: bool,
    context_failure: bool,
}

impl Provider for SizeLimitedProvider {
    fn name(&self) -> &'static str {
        "owned-image-fixture"
    }
    fn supports_image_request_reduction(&self) -> bool {
        true
    }
    fn stream_messages(
        &self,
        request: MessagesRequest,
    ) -> Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        let mut seen = self.seen.lock().unwrap();
        let bytes = serde_json::to_vec(&request).unwrap().len();
        seen.push(request);
        let mut events = Vec::new();
        if seen.len() == 1 || self.reject_again {
            if self.published {
                events.push(Ok(StreamEvent::ContentBlockStart {
                    index: 0,
                    content_block: ContentBlock::Text {
                        text: "partial".into(),
                    },
                }));
            }
            events.push(Err(kcoder_api::ApiErrorKind::Http {
                error_type: "request_too_large".into(),
                message: "fixture rejection".into(),
                metadata: kcoder_api::HttpErrorMetadata {
                    context_rejection: None,
                    status: 413,
                    request_body_bytes: std::num::NonZeroU32::new(bytes.try_into().unwrap()),
                    provider_code: self
                        .context_failure
                        .then(|| "context_length_exceeded".into()),
                    provider_type: None,
                    retry_after: None,
                    rejected_reasoning_parameter: None,
                },
            }));
        } else {
            events.push(Ok(StreamEvent::ContentBlockStart {
                index: 0,
                content_block: ContentBlock::Text {
                    text: "image accepted".into(),
                },
            }));
            events.push(Ok(StreamEvent::ContentBlockStop { index: 0 }));
            events.push(Ok(StreamEvent::MessageStop));
        }
        Ok(Box::pin(futures::stream::iter(events)))
    }
}

fn picture() -> ImageSource {
    let img = image::RgbImage::from_fn(480, 320, |x, y| {
        let n = (y * 480 + x).wrapping_mul(2654435761);
        image::Rgb([(n >> 16) as u8, (n >> 8) as u8, n as u8])
    });
    let mut data = std::io::Cursor::new(Vec::new());
    img.write_to(&mut data, image::ImageFormat::Png).unwrap();
    ImageSource::base64("image/png", STANDARD.encode(data.into_inner()))
}

fn user_image(messages: &kcoder_types::SharedMessages) -> &ImageSource {
    messages
        .iter()
        .find_map(|message| {
            let Message::User { content, .. } = message else {
                return None;
            };
            content.iter().find_map(|block| match block {
                ContentBlock::Image { source } => Some(source),
                _ => None,
            })
        })
        .expect("user image")
}

#[tokio::test]
async fn confirmed_rejection_reduces_the_wire_copy_once_without_changing_history() {
    let source = picture();
    for (max_retries, training, partial, again, count) in [
        (2, false, false, false, 2),
        (5, false, false, true, 2),
        (0, false, false, false, 1),
        (2, true, false, false, 1),
        (2, false, true, false, 1),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let mut settings = crate::test_support::engine_builder::fixture_settings();
        settings.max_retries = max_retries;
        settings.training_mode = training;
        let provider = Arc::new(SizeLimitedProvider {
            published: partial,
            reject_again: again,
            ..Default::default()
        });
        let engine = test_engine_with_settings(provider.clone(), temp.path(), settings);
        engine.state.add_message(Message::user_content(vec![
            ContentBlock::Text {
                text: "Describe the complete picture".into(),
            },
            ContentBlock::Image {
                source: source.clone(),
            },
        ]));
        let events = engine
            .run_turn_stream(&kcoder_permissions::AutoAllowPrompt)
            .collect::<Vec<_>>()
            .await;
        let seen = provider.seen.lock().unwrap();
        assert_eq!(
            seen.len(),
            count,
            "requests after 413, training={training}, partial={partial}"
        );
        assert_eq!(user_image(&seen[0].messages), &source);
        assert_eq!(
            user_image(&engine.state.shared_messages_with_revision().0),
            &source
        );
        if count == 2 {
            let reduced = user_image(&seen[1].messages);
            assert!(reduced.data.len() < source.data.len());
            let decoded = STANDARD.decode(&reduced.data).unwrap();
            let info = kcoder_tools::image_input::inspect(&decoded, &reduced.media_type).unwrap();
            assert_eq!((info.width, info.height), (480, 320));
            assert!(seen[1].messages.iter().any(|message| {
                message
                    .preview(100)
                    .contains("Describe the complete picture")
            }));
            assert_eq!(seen[0].system, seen[1].system);
        }
        let failures = events
            .iter()
            .filter_map(|e| match e {
                EngineEvent::ProviderFailed { details, .. } => Some(details),
                _ => None,
            })
            .collect::<Vec<_>>();
        if count == 2 && !again {
            assert!(failures.is_empty());
        } else {
            assert_eq!(failures.len(), 1);
            assert_eq!(failures[0].http_status, Some(413));
            assert_eq!(
                failures[0].request_body_bytes,
                Some(serde_json::to_vec(seen.last().unwrap()).unwrap().len() as u64)
            );
        }
    }
}
