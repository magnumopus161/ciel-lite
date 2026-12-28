//! API keys at rest: encrypted with Windows DPAPI, so only this Windows user can
//! read them back. In the JSON files a protected key looks like `dpapi:<base64>`.

use std::{fs, path::Path, ptr};

use base64::{engine::general_purpose::STANDARD, Engine};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB},
};

const PREFIX: &str = "dpapi:";

fn dpapi(input: &[u8], protect: bool) -> Option<Vec<u8>> {
    let input = CRYPT_INTEGER_BLOB { cbData: input.len().try_into().ok()?, pbData: input.as_ptr().cast_mut() };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: ptr::null_mut() };
    let flags = CRYPTPROTECT_UI_FORBIDDEN;
    // SAFETY: `input` describes a live slice that is only read; `output` is
    // allocated by the call, copied and then freed exactly once.
    unsafe {
        let ok = if protect {
            CryptProtectData(&input, ptr::null(), ptr::null(), ptr::null(), ptr::null(), flags, &mut output)
        } else {
            CryptUnprotectData(&input, ptr::null_mut(), ptr::null(), ptr::null(), ptr::null(), flags, &mut output)
        };
        if ok == 0 {
            return None;
        }
        let bytes = if output.cbData == 0 || output.pbData.is_null() {
            Vec::new()
        } else {
            std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec()
        };
        if !output.pbData.is_null() {
            LocalFree(output.pbData.cast());
        }
        Some(bytes)
    }
}

/// The stored form of a key; one that is empty or already protected is unchanged.
pub fn seal(key: &str) -> Result<String, String> {
    if key.is_empty() || key.starts_with(PREFIX) {
        return Ok(key.to_string());
    }
    let sealed = dpapi(key.as_bytes(), true).ok_or("Windows could not encrypt the API key")?;
    Ok(format!("{PREFIX}{}", STANDARD.encode(sealed)))
}

/// The usable key. Plain text from older versions is passed through.
pub fn reveal(stored: &str) -> Result<String, String> {
    let Some(data) = stored.strip_prefix(PREFIX) else { return Ok(stored.to_string()) };
    STANDARD
        .decode(data)
        .ok()
        .and_then(|sealed| dpapi(&sealed, false))
        .and_then(|plain| String::from_utf8(plain).ok())
        .ok_or_else(|| "cannot decrypt the saved API key, enter it again in Settings".into())
}

fn server(url: &str) -> Option<String> {
    reqwest::Url::parse(url.trim()).ok().map(|u| u.origin().ascii_serialization())
}

/// What to store when settings are saved. The UI never sees the stored key, so an
/// empty field means "keep it", but only for the server it was entered for.
pub fn update(typed: &str, stored: &str, clear: bool, old_url: &str, new_url: &str) -> Result<String, String> {
    if !typed.trim().is_empty() {
        return seal(typed.trim());
    }
    if clear || stored.is_empty() {
        return Ok(String::new());
    }
    if !new_url.trim().is_empty() && server(old_url) != server(new_url) {
        return Err("the server changed: enter the API key again, or tick \"Delete the saved key\"".into());
    }
    seal(stored)
}

/// Replaces the file in one step, so a crash leaves the old or the new one.
pub fn write_json(path: &Path, value: &impl serde::Serialize) -> Result<(), String> {
    let temp = path.with_extension("tmp");
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    fs::write(&temp, text).map_err(|e| e.to_string())?;
    fs::rename(&temp, path).map_err(|e| e.to_string())
}

/// Encrypts plain keys left by older versions. Other fields are kept as they are,
/// and the file is not touched unless every key can be read back.
pub fn migrate(path: &Path, fields: &[&str]) -> Result<(), String> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    let mut value: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let mut changed = false;
    for &field in fields {
        let Some(key) = value.get(field).and_then(|v| v.as_str()) else { continue };
        if key.is_empty() || key.starts_with(PREFIX) {
            continue;
        }
        let sealed = seal(key)?;
        if reveal(&sealed)? != key {
            return Err("the encrypted key cannot be read back".into());
        }
        value[field] = sealed.into();
        changed = true;
    }
    if changed {
        write_json(path, &value)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_file(name: &str, text: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ciel-secret-{}-{name}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");
        fs::write(&path, text).unwrap();
        path
    }

    #[test]
    fn a_sealed_key_comes_back_and_is_not_readable() {
        let sealed = seal("sk-secret-123").unwrap();
        assert!(sealed.starts_with(PREFIX) && !sealed.contains("secret"));
        assert_eq!(reveal(&sealed).unwrap(), "sk-secret-123");
        assert_eq!(seal(&sealed).unwrap(), sealed, "never sealed twice");
        assert_eq!(seal("").unwrap(), "");
        assert!(reveal("dpapi:AAAA").is_err());
    }

    #[test]
    fn migration_encrypts_plain_keys_and_keeps_everything_else() {
        let path = temp_file("migrate", r#"{"tts_key":"plain-tts","stt_key":"","tts_url":"u","later_field":7}"#);
        migrate(&path, &["tts_key", "stt_key"]).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains("plain-tts"));
        let value: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(reveal(value["tts_key"].as_str().unwrap()).unwrap(), "plain-tts");
        assert_eq!((&value["stt_key"], &value["tts_url"], &value["later_field"]), (&"".into(), &"u".into(), &7.into()));
        migrate(&path, &["tts_key", "stt_key"]).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), text, "second run changes nothing");
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_broken_or_missing_file_is_left_alone() {
        let path = temp_file("broken", "{ not json");
        assert!(migrate(&path, &["api_key"]).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{ not json");
        assert!(migrate(&path.with_file_name("none.json"), &["api_key"]).is_ok());
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn an_empty_field_keeps_the_key_only_for_the_same_server() {
        let old = seal("k").unwrap();
        let kept = update("", &old, false, "https://a.example/v1", "https://a.example/v1/openai").unwrap();
        assert_eq!(reveal(&kept).unwrap(), "k");
        assert!(update("", &old, false, "https://a.example/v1", "https://b.example/v1").is_err());
        assert!(update("", &old, false, "", "https://b.example/v1").is_err());
        assert_eq!(update("", &old, true, "https://a.example", "https://b.example").unwrap(), "");
        let new = update(" n ", &old, true, "https://a.example", "https://b.example").unwrap();
        assert_eq!(reveal(&new).unwrap(), "n");
        assert_eq!(reveal(&update("", "legacy", false, "", "").unwrap()).unwrap(), "legacy");
    }
}
