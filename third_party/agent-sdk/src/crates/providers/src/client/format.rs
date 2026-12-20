use anyhow::{anyhow, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ApiFormat {
    OpenAIChat,
    OpenAIResponses,
    Anthropic,
    Gemini,
    /// A model of another device of the account, run through its model
    /// relay (`client::relay_transport`).
    Relay,
}

impl ApiFormat {
    pub(crate) fn parse(value: &str) -> Result<Self> {
        let normalized = value.trim().to_ascii_lowercase();
        match normalized.as_str() {
            "openai" => Ok(Self::OpenAIChat),
            "response" | "responses" => Ok(Self::OpenAIResponses),
            "anthropic" => Ok(Self::Anthropic),
            "gemini" | "google" => Ok(Self::Gemini),
            format if obf_agent_core::types::ai::is_retired_subscription_format(format) => {
                Err(anyhow!(obf_agent_core::types::ai::UNSUPPORTED_MODEL_AUTH))
            }
            super::relay_transport::RELAY_FORMAT => Ok(Self::Relay),
            _ => Err(anyhow!("Unknown API format: {}", value)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::ApiFormat;

    #[test]
    fn gemini_api_key_format_is_distinct_from_code_assist() {
        for format in ["gemini", "google", " GEMINI "] {
            assert_eq!(ApiFormat::parse(format).unwrap(), ApiFormat::Gemini);
        }
        for format in ["gemini-code-assist", "gemini_code_assist", "code-assist"] {
            assert!(ApiFormat::parse(format)
                .unwrap_err()
                .to_string()
                .contains("provider API key"));
        }
    }

    #[test]
    fn unknown_api_formats_remain_rejected() {
        assert!(ApiFormat::parse("unknown-gateway").is_err());
    }
}
