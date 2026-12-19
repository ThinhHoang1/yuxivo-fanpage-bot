# Chạy Yuxivo trên máy chủ Google Cloud

Gói mã nguồn chứa bot, thư viện nội dung, tài nguyên, workflow và cấu hình Docker cho máy chủ Linux. Cấu hình cloud chạy một tiến trình bot liên tục trên VM có ổ đĩa bền vững. Có thể tắt máy cá nhân sau khi chuyển luồng sang VM.

Gói kèm hướng dẫn nội dung Yuxivo trong `.agents/skills/yuxivo-fanpage-growth`. AI Studio có thể dùng tài liệu này làm tham chiếu khi chỉnh mã. Các skill riêng của môi trường lập trình hiện tại không được cài tự động.

## Google AI Studio

AI Studio Build hỗ trợ nhập mã từ GitHub. Tài liệu hiện không hướng dẫn nhập trực tiếp một ZIP thành dự án Build. Nếu muốn chỉnh mã trong AI Studio, giải nén gói vào một kho GitHub rồi dùng Add files → Import from GitHub. Khả năng chạy bản xem trước và Publish của AI Studio còn phụ thuộc môi trường của Google.

Cloud Run mặc định có thể ngừng cấp CPU khi không có yêu cầu. Luồng này dùng long polling, lịch trong tiến trình và dữ liệu trên đĩa. Cấu hình trong gói hướng tới Compute Engine với ổ đĩa bền vững. Việc nhấn Publish trong AI Studio chưa tự thiết lập các điều kiện đó.

## Chuẩn bị máy chủ

1. Tạo VM Linux trên Compute Engine, chọn ổ đĩa bền vững đủ chứa ảnh, video và bản dựng Docker. Có thể bắt đầu thử với 2 vCPU và 8 GB RAM, rồi điều chỉnh theo thời gian dựng thực tế.
2. Cài Docker Engine và Docker Compose plugin theo tài liệu Docker. Truyền ZIP mã nguồn lên VM bằng phương thức chuyển tệp bạn đang dùng.
3. Giải nén mã nguồn vào một thư mục trên VM. Ví dụ dưới đây giả sử tệp ZIP nằm trong thư mục hiện tại.

```bash
mkdir -p "$HOME/yuxivo"
unzip Yuxivo-cloud.zip -d "$HOME/yuxivo"
cd "$HOME/yuxivo"
mkdir -p runtime/data
cp .env.cloud.example runtime/bot.env
```

4. Mở `runtime/bot.env` và điền thông tin Gemini, Facebook Page và Zalo của bạn. Sao chép lịch và chế độ tự đăng hiện dùng nếu cần giữ nguyên. Mẫu mặc định tắt tự đăng. Không đưa tệp cấu hình đang dùng lên AI Studio hoặc GitHub.
5. Nếu cần giữ lịch sử, xem phần chuyển dữ liệu bên dưới trước khi bật bot.
6. Khởi chạy bằng các lệnh sau.

```bash
docker compose -f compose.cloud.yml up -d --build
docker compose -f compose.cloud.yml ps
docker compose -f compose.cloud.yml logs --tail 80 yuxivo-bot
```

Docker dùng chính sách `unless-stopped` để khởi động lại container khi tiến trình hoặc Docker khởi động lại. VM và Docker vẫn cần hoạt động. Theo dõi trạng thái và dung lượng ổ đĩa định kỳ.

## Chuyển dữ liệu riêng

`Yuxivo-private-state.zip` là bản chụp riêng của hàng đợi, lịch sử bài, media được bản nháp tham chiếu và mô hình trong `data/models`. Gói này có nội dung và đường dẫn nguồn riêng tư. Chỉ chuyển tới máy chủ của bạn. Gói không chứa tệp `.env`, nhật ký, thông tin đăng nhập TikTok hoặc lịch sử chat của agent.

Trước khi chuyển chính thức, dừng bot cũ theo quy trình vận hành của bạn, tạo lại bản chụp mới nhất và giải nén gói dữ liệu vào thư mục `runtime` trên VM trước khi bật bot mới.

```bash
unzip Yuxivo-private-state.zip -d runtime
```

Chỉ chạy một bot với cùng cấu hình Zalo và Facebook tại một thời điểm. Nếu không chuyển dữ liệu, bot bắt đầu với hàng đợi và lịch sử mới. Hãy kiểm tra các bài gần nhất trước khi bật tự đăng.

## Phạm vi chạy trên cloud

- Bot dùng Gemini API trực tiếp. Antigravity CLI cục bộ và lệnh khởi động lại bằng PowerShell không hoạt động trong container Linux. Tính năng phụ thuộc riêng vào Antigravity cần được kiểm tra lại với Gemini.
- Mã và workflow n8n hiện có được giữ trong ZIP để tham khảo và phát triển. Compose cloud chỉ khởi chạy bot. Cấu hình n8n cũ dùng đường dẫn Windows, chưa được chuyển sang cloud trong gói này.
- Một số video phụ thuộc nguồn tải, dịch vụ TTS và hạn mức Gemini. Khả năng dùng mô hình Whisper cục bộ còn phụ thuộc bản FFmpeg trên máy chủ.
- Các ảnh xem trước Zalo có thể dùng dịch vụ lưu tệp tạm theo cơ chế sẵn có của dự án khi chưa cấu hình địa chỉ media riêng.
- VM, ổ đĩa, lưu lượng và API có thể phát sinh phí. Xem bảng giá Google Cloud và Gemini trước khi bật.

## Tạo lại gói trên Windows

Từ thư mục dự án, chạy lệnh sau để tạo ZIP mã nguồn và bản chụp riêng. Thêm `-Force` khi muốn thay các ZIP đã tạo.

```powershell
powershell -File scripts/cloud/package.ps1 -IncludePrivateState
```

Kết quả nằm trong `artifacts`. Nếu chỉ cần mã nguồn, bỏ `-IncludePrivateState`.

## Tài liệu tham khảo

- [Google AI Studio Build](https://ai.google.dev/gemini-api/docs/aistudio-build-mode)
- [Cloud Run và CPU nền](https://docs.cloud.google.com/run/docs/configuring/billing-settings)
- [Compute Engine](https://docs.cloud.google.com/compute/docs/overview)
- [Persistent Disk](https://docs.cloud.google.com/compute/docs/disks/persistent-disks)
- [Cài Docker Engine trên Debian](https://docs.docker.com/engine/install/debian/)
- [Chính sách khởi động lại Docker](https://docs.docker.com/engine/containers/start-containers-automatically/)
