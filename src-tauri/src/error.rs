use serde::Serialize;

/// The error every command returns. The webview receives `{ code, message }`.
#[derive(Debug, Serialize)]
pub struct CommandError {
    pub code: String,
    pub message: String,
}

impl CommandError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl From<std::io::Error> for CommandError {
    fn from(e: std::io::Error) -> Self {
        Self::new("io", e.to_string())
    }
}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self::new("error", message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_error_serialises_code_and_message() {
        let e = CommandError::new("google/timeout", "Timed out");
        assert_eq!(
            serde_json::to_value(&e).unwrap(),
            serde_json::json!({ "code": "google/timeout", "message": "Timed out" })
        );
    }

    #[test]
    fn io_error_maps_to_io_code() {
        let e: CommandError = std::io::Error::other("disk").into();
        assert_eq!(e.code, "io");
    }
}
