# Workflow n8n: Video Trung Quốc → Reels Yuxivo

Import `workflows/n8n/yuxivo-chinese-video-to-reel.json` vào n8n. Workflow có ba chế độ:

- `link`: dán URL công khai; dự án dùng downloader hiện có, kiểm tra URL an toàn, tải video rồi dựng Reels.
- `discover`: nhập chủ đề để pipeline săn clip phù hợp từ nguồn đang hỗ trợ.
- `watchlist`: quét danh sách nguồn đã cấu hình bằng lệnh `watch add`.

Các chế độ tạo phụ đề Hán–Pinyin–Việt, đọc lời dịch bằng giọng Edge TTS `vi-VN-HoaiMyNeural`, trộn tiếng đọc với âm gốc đã giảm âm lượng, dựng khung Yuxivo 9:16, lưu thành bản nháp và gửi preview qua Zalo nếu kênh thông báo đã cấu hình. Workflow không tự đăng lên Facebook.

## Điều kiện chạy

- Dùng n8n tự host bằng Docker trên máy Windows có repo tại `D:\Yuxivo-Fanpage-Bot`; workflow gọi video worker riêng trong mạng Docker.
- Dựng host bằng `docker compose -f docker-compose.n8n.yml up -d --build`; giao diện chỉ bind vào `127.0.0.1:5678`.
- Tạo owner account lần đầu tại `http://localhost:5678`, rồi import file JSON của workflow.
- Form đã bật Basic Auth; sau khi import, gán credential HTTP Basic Auth cho node trigger trước khi kích hoạt và chỉ chia sẻ URL với người được phép.
- Máy phải cài Node.js, dependencies của repo, FFmpeg/ffprobe, yt-dlp và môi trường AI/TTS đang dùng bởi bot.
- Nên đặt `EXECUTIONS_TIMEOUT=1800` cho n8n, vì tải, nhận diện, TTS và encode video có thể kéo dài.
- Với chế độ `watchlist`, thêm trước ít nhất một nguồn bằng `pnpm cli watch add <url> [label]`.
- Dùng URL video công khai. Nguồn yêu cầu đăng nhập, cookie hoặc vượt CAPTCHA sẽ bị từ chối theo hành vi downloader hiện tại.
- Container ghi video và trạng thái vào thư mục `data` dùng chung với bot Windows; script đổi đường dẫn media trong draft về dạng Windows để bot hiện tại đọc được.

Để dừng n8n, chạy `docker compose -f docker-compose.n8n.yml down`. Dữ liệu n8n còn trong Docker volume `yuxivo_n8n_data`; draft và video còn trong `data` của repo.

## Cách bật

1. Import JSON vào n8n, gán credential HTTP Basic Auth cho node `Nhận yêu cầu video`, rồi lưu workflow.
2. Chỉ kích hoạt sau khi credential đã gán; lấy Form URL production và chia sẻ riêng.
3. Gửi thử một link Bilibili/YouTube công khai hoặc chọn chế độ `discover` và nhập chủ đề.
4. Chờ trang kết quả; sau đó kiểm tra draft trong hàng chờ và preview Zalo. Việc duyệt/đăng vẫn theo quy trình hiện tại của bot.

Node HTTP Request gửi payload nhỏ tới video worker riêng; URL/chủ đề không được chạy qua shell. Worker chỉ mở cổng trong mạng Docker, chỉ xử lý một job tại một thời điểm và không publish tự động.
