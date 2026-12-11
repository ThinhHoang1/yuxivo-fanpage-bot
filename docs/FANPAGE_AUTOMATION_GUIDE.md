# Hướng dẫn vận hành Yuxivo Fanpage Automation (`@clp/fanpage-bot`)

Hệ thống tự động hóa quản lý Facebook Fanpage tích hợp **AI Agent tự chủ**, **Manga AI 4 khung linh vật Gấu Trúc Ngọc Bích Yuxivo**, **Reels Studio biên tập video Trung Quốc (sub 3 dòng Hán–Pinyin–Việt)**, **Zalo Bot duyệt bài siêu nhanh**, và **Meta Graph API v22.0 Publisher**.

---

## 1. Kiến trúc luồng hoạt động

```text
[Lịch hàng ngày / Lệnh Zalo Bot / Link Video Trung Quốc]
                       │
                       ▼
        🤖 Yuxivo Social AI Agent (Gemini Function Calling)
          ├── Soi lịch sử bài đã đăng (chống trùng lặp)
          ├── Tra kho 2,138+ từ HSK & ngữ pháp thật trong `content/`
          ├── 🎨 Manga AI 4 khung linh vật Yuxivo (Reference từ yuxivo-app-icon.png)
          ├── 🎬 Reels Studio (yt-dlp + Gemini Audio STT + ASS sub 3 dòng + FFmpeg 9:16)
          ├── 📘 Flashcard HSK / 📐 Ngữ pháp / 🧠 Mini Quiz / 🎞️ Vocab Reel
          └── ⭐ AI Critic chấm điểm & tối ưu caption trước khi gửi duyệt
                       │
                       ▼
     💬 Zalo Bot Platform Preview (bot-api.zaloplatforms.com)
          Nhắn 1 từ: [ok] Đăng ngay | [hen] Hẹn giờ vàng | [sua ...] | [doi] | [bo]
                       │
                       ▼
     📢 Meta Graph API v22.0 (Photo / Carousel / 3-Step Reels API + First Comment)
```

---

## 2. Bước 1 — Tạo Zalo Bot miễn phí trong 30 giây (`bot.zapps.me`)

Không cần giấy phép kinh doanh OA! Zalo Bot Platform cho phép tạo Bot cá nhân miễn phí tương tự Telegram Bot:

1. Mở Zalo (hoặc trình duyệt) truy cập **Zalo Bot Creator**: https://bot.zapps.me
2. Đăng nhập bằng tài khoản Zalo của ông → bấm **Tạo Bot mới** (VD: `Yuxivo Fanpage Bot`).
3. Copy **Bot Token** (`ZALO_BOT_TOKEN`) dán vào file `.env` ở thư mục gốc:

```env
ZALO_BOT_TOKEN="123456789:your-zalo-bot-token"
ZALO_ADMIN_CHAT_IDS=""
FANPAGE_APPROVAL_CHANNEL="zalo"
```

4. Chạy thử bot bằng lệnh `pnpm fanpage:bot`, sau đó mở Zalo nhắn `/start` cho con Bot vừa tạo → Bot sẽ tự trả về đúng **`ZALO_ADMIN_CHAT_IDS`** của ông!
5. Dán `ZALO_ADMIN_CHAT_IDS` đó vào `.env` rồi khởi động lại `pnpm fanpage:bot` là xong (chỉ mình ông được quyền điều khiển Fanpage!).

> **Mẹo hiện ảnh Manga trực tiếp ngay trong khung chat Zalo (`sendPhoto`):**
> - Mặc định Bot đã bật sẵn **Local Preview Server** tại `http://localhost:4321/preview/<mã-bài>` để xem ảnh Manga & video Reels nét căng trên máy tính.
> - Nếu muốn ảnh Manga hiện trực tiếp ngay trong tin nhắn Zalo trên điện thoại, chỉ cần bật 1 đường tunnel miễn phí (VD `cloudflared tunnel --url http://localhost:4321`) rồi dán URL HTTPS đó vào `FANPAGE_MEDIA_PUBLIC_BASE_URL` trong `.env`!

---

## 3. Bước 2 — Lấy Facebook Page Access Token VĨNH VIỄN (2 phút)

Vì ông đã có sẵn **Facebook Page** và **Meta Developer App**, chỉ cần chạy trợ lý tích hợp sẵn trong repo:

1. Mở **Meta Graph API Explorer**: https://developers.facebook.com/tools/explorer/
2. Chọn Meta App → mục **User or Page** chọn **Get User Access Token**.
3. Tick đủ 3 quyền:
   - `pages_show_list`
   - `pages_read_engagement`
   - `pages_manage_posts`
4. Bấm **Generate Access Token** → chọn đúng Fanpage của ông → Copy mã User Token ngắn hạn.
5. Chạy lệnh sau tại thư mục gốc dự án:

```powershell
pnpm fanpage:token
```

Trợ lý tự đổi sang **Page Access Token không bao giờ hết hạn (`expires_at = 0`)**, kiểm tra đủ quyền qua `/debug_token`, và tự lưu an toàn vào `.env`.

> **Lưu ý:** Trong Meta Developer Dashboard, chuyển App sang chế độ **Live** để bài đăng API hiển thị công khai cho toàn bộ người theo dõi Fanpage.

---

## 4. Bước 3 — Kiểm tra & khởi chạy Bot hàng ngày

```powershell
# Kiểm tra toàn bộ công cụ (FFmpeg, yt-dlp, Chrome, Gemini, Zalo Bot, Facebook Token, kho HSK)
pnpm fanpage:status

# Khởi chạy Zalo Bot + Auto Scheduler hàng ngày 24/7
pnpm fanpage:bot
```

---

## 5. Cách điều khiển & duyệt bài siêu nhanh ngay trên Zalo

### A. Duyệt bài chỉ bằng 1 từ (áp dụng cho bản nháp mới nhất, hoặc thêm mã bài phía sau)
- `ok` (hoặc `ok <mã-bài>`) — **✅ Đăng NGAY lên Facebook Page** (tự động thả First Comment!)
- `hen` — **🌟 Hẹn giờ đăng vào khung giờ vàng tiếp theo** (`08:00` / `12:00` / `19:30` giờ VN)
- `hen2h` — **📅 Hẹn đăng sau 2 tiếng**
- `sua <caption mới>` — **✏️ Thay thế caption ngay lập tức**
- `doi` — **🔄 Tạo bản Manga / bài khác thay thế**
- `bo` — **🗑️ Bỏ qua bản nháp này**

### B. Ra lệnh cho AI Agent & Tạo Manga linh vật Yuxivo
- `/agent vẽ tập manga Yuxivo đi gọi trà sữa ở Thượng Hải dạy câu 少糖去冰`
- `/agent xem lịch sử gần đây rồi tự tạo 1 bài thật cuốn cho tối nay`
- `/daily` — Tạo trọn bộ **3 bài cả ngày** (Sáng Manga Yuxivo + Trưa Mini Quiz + Tối AI Agent)
- `/manga [chủ đề]` — Tạo tập Manga AI 4 khung linh vật Yuxivo ngay lập tức
- `/vocab [1-6]` | `/grammar` | `/quiz [1-6]` | `/vreel [1-6]`

### C. Lấy video Trung Quốc → Edit Reels 9:16 sub 3 dòng → Đẩy Facebook Reels
- **Dán thẳng link video** (Douyin / Bilibili / YouTube Shorts / TikTok — kể cả nguyên đoạn share tiếng Trung từ Douyin) vào khung chat Zalo Bot → Bot tự tải (`yt-dlp`), Gemini nghe bóc băng sub 3 dòng (Chữ Hán + Pinyin vàng + Tiếng Việt), FFmpeg làm nền mờ/crop 9:16 + gắn logo Yuxivo + hook banner → báo lại Zalo để ông nhắn `ok` đăng thẳng lên Facebook Reels!
- **Hoặc theo dõi tự động kênh nguồn**: `/watch add <link kênh YouTube/Bilibili> <Tên>` → `/watch scan`.

---

## 6. Quy trình Workflow Tự động Tạo bài Hàng ngày (3 chế độ chạy)

Mỗi ngày hệ thống tự vận hành theo 3 khung giờ vàng Việt Nam (`Asia/Ho_Chi_Minh`):
- **07:30 → 08:00 Sáng**: 🎨 Sáng tác & vẽ **Manga AI 4 khung linh vật Yuxivo** (giữ đồng nhất nhân vật bằng ảnh reference `yuxivo-app-icon.png`).
- **11:30 → 12:00 Trưa**: 🧠 Tạo **Mini Quiz HSK tương tác** kích thích comment giờ nghỉ trưa.
- **19:00 → 19:30 Tối**: 🤖 **Yuxivo AI Agent** tự soi lịch sử bài gần nhất để sáng tạo bài tối + quét **Watchlist kênh video Trung Quốc** xuất Reels 9:16 sub 3 dòng.

Chọn 1 trong 3 cách chạy tự động hàng ngày:
1. **Chạy 24/7 trên máy/VPS (`pnpm fanpage:bot`)**: Zalo Bot online + tự tạo bài đúng khung giờ vàng gửi sang Zalo duyệt.
2. **Chạy trên Cloud bằng GitHub Actions (`.github/workflows/daily-fanpage-content.yml`)**: Tự chạy 07:30 sáng, 11:30 trưa, 19:00 tối (giờ VN) kể cả khi tắt máy tính (chỉ cần thêm `GEMINI_API_KEY`, `ZALO_BOT_TOKEN`, `ZALO_ADMIN_CHAT_IDS`, `FB_PAGE_ID`, `FB_PAGE_ACCESS_TOKEN` vào GitHub Secrets).
3. **Chạy tự động trên Windows Task Scheduler**:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\apps\fanpage-bot\scripts\register-daily-task.ps1 -Time "07:30"
   ```
   (Hoặc chạy tay bất cứ lúc nào: `pnpm fanpage:daily`).

*(Kênh Telegram Bot vẫn được giữ nguyên làm tùy chọn song song nếu ông muốn bật thêm `TELEGRAM_BOT_TOKEN` và đặt `FANPAGE_APPROVAL_CHANNEL="both"`.)*
