//! The avatar's `[mood:x]` and `[act:y]` tags are stage directions: never remembered.

pub fn strip(reply: &str) -> String {
    let mut out = String::new();
    let mut rest = reply;
    while let Some(open) = rest.find('[') {
        out.push_str(&rest[..open]);
        let inside = &rest[open + 1..];
        let value = inside.strip_prefix("mood:").or_else(|| inside.strip_prefix("act:"));
        match value.map(|v| v.trim_start_matches(|c: char| c.is_ascii_lowercase())).and_then(|v| v.strip_prefix(']')) {
            Some(after) => rest = after.trim_start_matches([' ', '\t']),
            None => {
                out.push('[');
                rest = inside;
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_are_removed_wherever_they_are() {
        assert_eq!(strip("[mood:happy] [act:wave] Chào!"), "Chào!");
        assert_eq!(strip("Được. [mood:sad]Tiếc quá"), "Được. Tiếc quá");
    }

    #[test]
    fn other_brackets_stay() {
        for text in ["[im lặng]", "xem [1]", "[mood:Vui] [act: x]", "[mood:abc", "à [act:"] {
            assert_eq!(strip(text), text);
        }
    }
}
