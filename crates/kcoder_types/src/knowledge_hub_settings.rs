use serde::{Deserialize, Deserializer, Serialize};

/// Server fields used to read and partially update a knowledge base's behavior.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunking: Option<KnowledgeHubKbChunking>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retrieval: Option<KnowledgeHubKbRetrieval>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qa: Option<KnowledgeHubKbQa>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbChunking {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strategy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_size: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_overlap: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub separators: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_child: Option<KnowledgeHubKbParentChild>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbParentChild {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_chunk_size: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_chunk_size: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbRetrieval {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_k: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vector_threshold: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keyword_threshold: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vector_weight: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keyword_weight: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rerank: Option<KnowledgeHubKbRerank>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mmr: Option<KnowledgeHubKbMmr>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query_rewrite: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbRerank {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_k: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub threshold: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbMmr {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lambda: Option<f64>,
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbQa {
    /// Explicit null resets the server override. Omission leaves it unchanged.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub system_prompt: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub temperature: Option<Option<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_context_chunks: Option<u32>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub no_match_reply: Option<Option<String>>,
}

impl KnowledgeHubKbSettings {
    pub fn validate_patch(&self) -> Result<(), &'static str> {
        if self == &Self::default() {
            return Err("knowledge base settings must include a change");
        }
        if let Some(chunking) = &self.chunking {
            chunking.validate_patch()?;
        }
        if let Some(retrieval) = &self.retrieval {
            retrieval.validate_patch()?;
        }
        if let Some(qa) = &self.qa {
            if qa == &KnowledgeHubKbQa::default() {
                return Err("qa must include a change");
            }
            check_count(
                qa.max_context_chunks,
                "qa.maxContextChunks must be between 1 and 30",
            )?;
            if !qa
                .temperature
                .flatten()
                .is_none_or(|value| (0.0..=2.0).contains(&value))
            {
                return Err("qa.temperature must be between 0 and 2");
            }
            check_text(
                &qa.system_prompt,
                8000,
                "qa.systemPrompt exceeds 8000 characters",
            )?;
            check_text(
                &qa.no_match_reply,
                2000,
                "qa.noMatchReply exceeds 2000 characters",
            )?;
        }
        Ok(())
    }
}

impl KnowledgeHubKbChunking {
    fn validate_patch(&self) -> Result<(), &'static str> {
        if self == &Self::default() {
            return Err("chunking must include a change");
        }
        if !self.strategy.as_deref().is_none_or(|strategy| {
            matches!(strategy, "auto" | "heading" | "heuristic" | "recursive")
        }) {
            return Err("invalid chunking.strategy");
        }
        if !self
            .chunk_size
            .is_none_or(|size| (100..=10_000).contains(&size))
        {
            return Err("chunking.chunkSize must be between 100 and 10000");
        }
        if self
            .chunk_overlap
            .is_some_and(|overlap| overlap > self.chunk_size.unwrap_or(10_000) / 2)
        {
            return Err("chunking.chunkOverlap must be between 0 and half of chunkSize");
        }
        if !self.separators.as_ref().is_none_or(|items| {
            items.len() <= 20 && items.iter().all(|item| (1..=16).contains(&item.len()))
        }) {
            return Err("chunking.separators allows at most 20 separators of 1 to 16 bytes");
        }
        if let Some(parent_child) = &self.parent_child {
            if parent_child == &KnowledgeHubKbParentChild::default() {
                return Err("chunking.parentChild must include a change");
            }
            if !parent_child
                .parent_chunk_size
                .is_none_or(|size| (200..=20_000).contains(&size))
            {
                return Err("chunking.parentChild.parentChunkSize must be between 200 and 20000");
            }
            if !parent_child.child_chunk_size.is_none_or(|size| {
                (50..parent_child.parent_chunk_size.unwrap_or(20_000)).contains(&size)
            }) {
                return Err(
                    "chunking.parentChild.childChunkSize must be at least 50 and smaller than parentChunkSize",
                );
            }
        }
        Ok(())
    }
}

impl KnowledgeHubKbRetrieval {
    fn validate_patch(&self) -> Result<(), &'static str> {
        if self == &Self::default() {
            return Err("retrieval must include a change");
        }
        if !self
            .mode
            .as_deref()
            .is_none_or(|mode| matches!(mode, "hybrid" | "vector" | "keyword"))
        {
            return Err("invalid retrieval.mode");
        }
        check_count(self.top_k, "retrieval.topK must be between 1 and 30")?;
        if !self
            .keyword_threshold
            .is_none_or(|value| value.is_finite() && value >= 0.0)
        {
            return Err("retrieval.keywordThreshold must be nonnegative");
        }
        for (value, error) in [
            (
                self.vector_threshold,
                "retrieval.vectorThreshold must be between 0 and 1",
            ),
            (
                self.vector_weight,
                "retrieval.vectorWeight must be between 0 and 1",
            ),
            (
                self.keyword_weight,
                "retrieval.keywordWeight must be between 0 and 1",
            ),
            (
                self.rerank.as_ref().and_then(|rerank| rerank.threshold),
                "retrieval.rerank.threshold must be between 0 and 1",
            ),
            (
                self.mmr.as_ref().and_then(|mmr| mmr.lambda),
                "retrieval.mmr.lambda must be between 0 and 1",
            ),
        ] {
            if !value.is_none_or(|value| (0.0..=1.0).contains(&value)) {
                return Err(error);
            }
        }
        if let Some(rerank) = &self.rerank {
            if rerank == &KnowledgeHubKbRerank::default() {
                return Err("retrieval.rerank must include a change");
            }
            check_count(
                rerank.top_k,
                "retrieval.rerank.topK must be between 1 and 30",
            )?;
        }
        if self.mmr.as_ref() == Some(&KnowledgeHubKbMmr::default()) {
            return Err("retrieval.mmr must include a change");
        }
        Ok(())
    }
}

fn check_count(value: Option<u32>, error: &'static str) -> Result<(), &'static str> {
    if value.is_none_or(|value| (1..=30).contains(&value)) {
        Ok(())
    } else {
        Err(error)
    }
}

fn check_text(
    value: &Option<Option<String>>,
    max_chars: usize,
    error: &'static str,
) -> Result<(), &'static str> {
    if value
        .as_ref()
        .and_then(|value| value.as_deref())
        .is_none_or(|value| value.trim().chars().count() <= max_chars)
    {
        Ok(())
    } else {
        Err(error)
    }
}
