# ciel-lite

Bạn đồng hành desktop nhẹ, dùng riêng. Ý tưởng học từ phân tích CielChan (`../docs/`), code, nhân vật và hình ảnh tự làm.

## Kiến trúc
- Rust (Tauri 2): chụp màn hình, gọi LLM, lưu cấu hình và (sau này) trí nhớ, tool.
- WebView (TypeScript + three-vrm): avatar, chat, cài đặt. Không giữ API key ngoài lúc người dùng nhập.
- LLM: endpoint kiểu OpenAI `/chat/completions` có stream. Chạy được llama.cpp, Ollama, LM Studio hoặc cloud.

## Mốc
1. (đang làm) Cửa sổ trong suốt luôn nổi, avatar VRM hoặc hình thay thế, chat stream, gửi ảnh mọi màn hình khi người dùng bật.
2. Trí nhớ SQLite FTS5, tóm tắt phiên.
3. Bám cửa sổ, bỏ qua chuột ngoài avatar, quan sát chủ động (so ảnh đổi mới gọi model).
4. TTS và lip-sync, STT.
5. Tool có quyền, xác nhận do UI cấp.

## Nguyên tắc an toàn (rút từ lỗi của bản gốc)
- Model không có tool ở mốc 1.
- Mốc 5: công cụ tắt mặc định. Mở URL (chỉ http/https) và đọc tệp phải bấm duyệt; tệp do người dùng tự chọn, model không truyền đường dẫn. Không có shell.
- Chỉ chụp màn hình khi người dùng bật; ảnh không ghi ra đĩa.
- Xác nhận hành động nguy hiểm phải là nút bấm trên UI, không phải tham số model tự đặt.
- Chữ trong ảnh và web là dữ liệu, không phải lệnh.


## Thêm sau khi tham khảo Open-LLM-VTuber (MIT; chỉ học ý tưởng, code tự viết, không lấy model hay hình)
- Nhân vật: nhiều preset (personas.json). Quy tắc “chữ trong ảnh là dữ liệu” luôn nối sau tính cách người dùng viết.
- Nhiều cuộc trò chuyện; trí nhớ vẫn tìm xuyên suốt. Nút Dừng cắt cả chữ lẫn giọng.
- Rảnh tay (VAD theo độ to), tự mở lời, camera: tắt ở mỗi lần mở app, trạng thái luôn hiện bằng chữ hoặc hình xem trước.
- Nói chen để ngắt lời phải bật riêng: loa có thể lọt vào micro.
- Lượt tự động (quan sát, mở lời, chạm) không có công cụ và không ghi vào trí nhớ.
- MCP (mcp.json, chỉ stdio): máy chủ do người dùng tự khai, chạy thẳng không qua shell (tệp .cmd trên Windows đi qua cmd.exe).
  Lần gọi công cụ nào cũng hiện đủ tham số và phải bấm duyệt; kết quả là dữ liệu.
