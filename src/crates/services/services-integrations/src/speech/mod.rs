//! Realtime speech integration services.

mod error;
#[cfg(feature = "speech-realtime")]
mod realtime;

pub use error::{SpeechError, SpeechResult};
use error::{SpeechError as OpenBitFunError, SpeechResult as OpenBitFunResult};
pub use openbitfun_core_types::speech::*;
#[cfg(feature = "speech-realtime")]
pub use realtime::VolcengineRealtimeSpeechConfig;

#[derive(Clone)]
pub struct SpeechService {
    #[cfg(feature = "speech-realtime")]
    realtime: realtime::RealtimeSpeechRegistry,
}

impl SpeechService {
    pub fn new() -> Self {
        Self {
            #[cfg(feature = "speech-realtime")]
            realtime: realtime::RealtimeSpeechRegistry::default(),
        }
    }
}

impl Default for SpeechService {
    fn default() -> Self {
        Self::new()
    }
}
