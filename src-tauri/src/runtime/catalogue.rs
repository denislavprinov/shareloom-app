//! The model catalogue, `src/catalogue/models.json`, compiled in and parsed once.

use std::sync::LazyLock;

use serde::Deserialize;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogueModel {
    pub id: String,
    pub name: String,
    pub family: String,
    pub gguf_url: String,
    pub sha256: String,
    /// `rename_all` alone would give `sizeGb`.
    #[serde(rename = "sizeGB")]
    pub size_gb: f64,
    pub layers: u32,
    #[serde(rename = "memoryGB")]
    pub memory_gb: f64,
    pub license: String,
}

static CATALOGUE: LazyLock<Vec<CatalogueModel>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../src/catalogue/models.json"))
        .expect("src/catalogue/models.json is a valid catalogue")
});

/// Every model, in the catalogue's order.
pub fn catalogue() -> &'static [CatalogueModel] {
    &CATALOGUE
}

pub fn model(id: &str) -> Option<&'static CatalogueModel> {
    catalogue().iter().find(|m| m.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_catalogue_matches_json() {
        let json: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../../src/catalogue/models.json")).unwrap();
        assert_eq!(catalogue().len(), json.len());
        assert_eq!(model("qwen3-8b-q4km").unwrap().layers, 36);
    }
}
