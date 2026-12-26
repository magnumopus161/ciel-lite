//! Character presets: who the assistant is. Stored in personas.json next to config.json.

use std::{fs, path::PathBuf};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

const MAX_PRESETS: usize = 30;
const MAX_NAME_CHARS: usize = 60;
const MAX_PROMPT_CHARS: usize = 4000;

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct Persona {
    pub name: String,
    pub prompt: String,
    /// Language code the voice translates into; empty reads the reply as written.
    pub speak_language: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct Personas {
    pub active: usize,
    pub list: Vec<Persona>,
}

impl Default for Personas {
    fn default() -> Self {
        let preset = |name: &str, prompt: &str| Persona { name: name.into(), prompt: prompt.into(), ..Default::default() };
        Personas {
            active: 0,
            list: vec![
                preset("Bạn đồng hành", crate::llm::DEFAULT_PERSONA),
                preset(
                    "Trợ lý gọn",
                    "Bạn là trợ lý trên màn hình máy tính. Trả lời thẳng vào việc, chính xác, không rào đón, \
                     bằng ngôn ngữ người dùng đang dùng.",
                ),
                preset(
                    "Bạn học ngoại ngữ",
                    "Bạn là người bạn cùng luyện ngoại ngữ. Trò chuyện ngắn bằng thứ tiếng người dùng muốn học, \
                     sửa lỗi nhẹ nhàng và giải thích ngắn bằng tiếng Việt khi cần.",
                ),
            ],
        }
    }
}

impl Personas {
    /// Trims what came from the UI or a hand-edited file into something usable.
    fn tidy(mut self) -> Personas {
        self.list.truncate(MAX_PRESETS);
        for persona in &mut self.list {
            persona.name = persona.name.trim().chars().take(MAX_NAME_CHARS).collect();
            persona.prompt = persona.prompt.trim().chars().take(MAX_PROMPT_CHARS).collect();
        }
        if self.list.is_empty() {
            return Personas::default();
        }
        self.active = self.active.min(self.list.len() - 1);
        self
    }

    fn current(&self) -> Persona {
        self.list.get(self.active).cloned().unwrap_or_default()
    }
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::config_path(app)?.with_file_name("personas.json"))
}

#[tauri::command]
pub fn get_personas(app: AppHandle) -> Result<Personas, String> {
    match fs::read_to_string(path(&app)?) {
        Ok(text) => serde_json::from_str::<Personas>(&text)
            .map(Personas::tidy)
            .map_err(|e| format!("personas.json hỏng: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Personas::default()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn set_personas(app: AppHandle, personas: Personas) -> Result<Personas, String> {
    let personas = personas.tidy();
    let path = path(&app)?;
    let temp = path.with_extension("persona-tmp");
    let text = serde_json::to_string_pretty(&personas).map_err(|e| e.to_string())?;
    fs::write(&temp, text).map_err(|e| e.to_string())?;
    fs::rename(&temp, &path).map_err(|e| e.to_string())?;
    Ok(personas)
}

/// The character in use; the default one if the file cannot be read.
pub fn active(app: &AppHandle) -> Persona {
    get_personas(app.clone()).unwrap_or_default().current()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bad_input_is_tidied_into_something_usable() {
        let empty = Personas { active: 5, list: Vec::new() }.tidy();
        assert_eq!((empty.active, empty.list.len()), (0, 3));
        let long = Persona { name: "  tên  ".into(), prompt: "a".repeat(MAX_PROMPT_CHARS + 10), ..Default::default() };
        let tidied = Personas { active: 99, list: vec![long; MAX_PRESETS + 1] }.tidy();
        assert_eq!((tidied.list.len(), tidied.active), (MAX_PRESETS, MAX_PRESETS - 1));
        assert_eq!(tidied.current().name, "tên");
        assert_eq!(tidied.current().prompt.chars().count(), MAX_PROMPT_CHARS);
    }
}
