import type {
  HanziStoryPayload,
  NativeVsTextbookScript,
  ReflexChallengeScript,
  SlangTrapPayload,
} from '../core/types.js';

export type AskJsonFn = <T>(prompt: string, systemInstruction: string) => Promise<T | null>;

const CURATED_SLANG_TRAPS: SlangTrapPayload[] = [
  {
    mode: 'tone-trap',
    badgeVi: 'CÚ LỪA THANH ĐIỆU • HSK 1-2',
    titleVi: 'Nhầm 1 dấu thanh: Sủi cảo thành... đi ngủ?!',
    subtitleVi: 'Cặp từ kinh điển khiến 90% người mới học tiếng Trung đỏ mặt ở quán ăn!',
    leftItem: {
      labelVi: 'THANH 3 + THANH 3',
      zh: '水饺',
      pinyin: 'shuǐjiǎo',
      meaningVi: 'Sủi cảo (món ăn)',
    },
    rightItem: {
      labelVi: 'THANH 4 + THANH 4',
      zh: '睡觉',
      pinyin: 'shuìjiào',
      meaningVi: 'Đi ngủ',
    },
    dialogueDuck: {
      zh: '老板，我要一碗睡觉！',
      pinyin: 'Lǎobǎn, wǒ yào yì wǎn shuìjiào!',
      vi: 'Ông chủ ơi, cho em một bát... đi ngủ ạ!',
    },
    dialoguePanda: {
      zh: '哈哈，那是水饺 (shuǐjiǎo) 啦！',
      pinyin: 'Hāhā, nà shì shuǐjiǎo la!',
      vi: 'Haha, sủi cảo là shuǐjiǎo nha Vịt ơi!',
    },
    memoryTipVi: 'Mẹo nhớ: Sủi cảo có 水 (nước - thanh 3 xuống rồi lên) → đọc nhẹ nhàng shuǐjiǎo; Đi ngủ rơi dứt khoát thanh 4 → shuìjiào!',
    hskLevel: 1,
    caption: [
      '😂 CÚ LỪA THANH ĐIỆU KINH ĐIỂN: 水饺 (shuǐjiǎo) vs 睡觉 (shuìjiào)!',
      '',
      '🥟 水饺 (shuǐjiǎo) — Sủi cảo',
      '😴 睡觉 (shuìjiào) — Đi ngủ',
      '',
      'Đi ăn quán Trung mà đọc nhầm "Tôi muốn sủi cảo" thành "Tôi muốn đi ngủ" là cả quán quay lại nhìn luôn đó nha! 😂',
      '💾 Lưu lại ngay kẻo ra quán lại lỡ miệng giống Vịt Trắng!',
      '👇 Bạn từng đọc nhầm thanh điệu cặp từ nào hài nhất? Kể nghe với!',
      '',
      '#Yuxivo #HocTiengTrung #CuLuaThanhDieu #TiengTrungGiaoTiep #HSK1',
    ].join('\n'),
    firstComment: '🐼 Lưu ý phát âm: Khi 2 thanh 3 đứng cạnh nhau trong 水饺 (shuǐ + jiǎo), chữ đầu biến thành thanh 2 → đọc là "shuí-jiǎo" siêu tự nhiên luôn nhé!',
  },
  {
    mode: 'douyin-slang',
    badgeVi: 'TIẾNG LÓNG DOUYIN HOT • GEN Z',
    titleVi: '吃瓜 (chīguā) — Nghĩa đen ăn dưa, nghĩa thật là gì?',
    subtitleVi: 'Cụm từ xuất hiện dày đặc trên Douyin & Weibo mà sách giáo khoa không dạy!',
    leftItem: {
      labelVi: 'NGHĨA ĐEN (TỪNG CHỮ)',
      zh: '吃 + 瓜',
      pinyin: 'chī + guā',
      meaningVi: 'Ăn dưa (hấu)',
    },
    rightItem: {
      labelVi: 'NGHĨA THẬT GEN Z',
      zh: '吃瓜',
      pinyin: 'chīguā',
      meaningVi: 'Hóng drama, hóng chuyện!',
    },
    dialogueDuck: {
      zh: '熊猫快来看，今天有大瓜！',
      pinyin: 'Xióngmāo kuài lái kàn, jīntiān yǒu dà guā!',
      vi: 'Gấu ơi mau lại xem, hôm nay có drama siêu to!',
    },
    dialoguePanda: {
      zh: '等等我，我拿个板凳一起吃瓜！',
      pinyin: 'Děngděng wǒ, wǒ ná ge bǎndèng yìqǐ chīguā!',
      vi: 'Đợi tớ lấy cái ghế đẩu ra hóng chung với!',
    },
    memoryTipVi: 'Mở rộng cực hot: 吃瓜群众 (chīguā qúnzhòng) = "quần chúng ăn dưa" (hội ngồi hóng biến trên mạng)!',
    hskLevel: 2,
    caption: [
      '🍉 TIẾNG LÓNG DOUYIN SIÊU HOT: 吃瓜 (chīguā) KHÔNG PHẢI CHỈ LÀ ĂN DƯA!',
      '',
      'Trong khẩu ngữ mạng Trung Quốc, 吃瓜 = ngồi hóng drama, hóng chuyện nóng hổi!',
      '• 有大瓜 (yǒu dà guā): Có biến lớn / drama cực to',
      '• 吃瓜群众 (chīguā qúnzhòng): Hội quần chúng hóng chuyện',
      '',
      '👇 Tag ngay đứa bạn "chiến thần 吃瓜" mỗi khi có biến vào đây nhận hàng nào! 😂',
      '',
      '#Yuxivo #TiengLongTrungQuoc #HocTiengTrung #Douyin #TiengTrungGiaoTiep',
    ].join('\n'),
    firstComment: '🦆 Đặt câu thử ngay: "我不说话，我就安静吃瓜" (Wǒ bù shuōhuà, wǒ jiù ānjìng chīguā) = "Tớ không nói gì đâu, tớ chỉ ngồi im hóng drama thôi!"',
  },
  {
    mode: 'tone-trap',
    badgeVi: 'CÚ LỪA THANH ĐIỆU • HSK 2',
    titleVi: '问 (hỏi) vs 吻 (hôn): Đọc nhầm là tỏ tình luôn?!',
    subtitleVi: 'Khác nhau đúng 1 dấu thanh điệu nhưng kết cục khác nhau một trời một vực!',
    leftItem: {
      labelVi: 'THANH 4 (RƠI MẠNH)',
      zh: '问',
      pinyin: 'wèn',
      meaningVi: 'Hỏi (đường, tên...)',
    },
    rightItem: {
      labelVi: 'THANH 3 (XUỐNG LÊN)',
      zh: '吻',
      pinyin: 'wěn',
      meaningVi: 'Hôn',
    },
    dialogueDuck: {
      zh: '请问，我可以吻你一下吗？',
      pinyin: 'Qǐngwèn, wǒ kěyǐ wěn nǐ yíxià ma?',
      vi: 'Xin hỏi, tớ có thể... hôn cậu một cái không? (ý định hỏi!)',
    },
    dialoguePanda: {
      zh: '啊？！你是想问我问题吧！',
      pinyin: 'A?! Nǐ shì xiǎng wèn wǒ wèntí ba!',
      vi: 'Hả?! Ý cậu là muốn HỎI (wèn) tớ 1 câu đúng không?!',
    },
    memoryTipVi: 'Mẹo nhớ: Chữ 问 có bộ 门 (cửa) + 口 (miệng) → ghé cửa mở miệng HỎI là thanh 4 dứt khoát (wèn)!',
    hskLevel: 2,
    caption: [
      '😳 CẨN THẬN LỠ MIỆNG: 问 (wèn - hỏi) vs 吻 (wěn - hôn)!',
      '',
      '❓ 问 (wèn — thanh 4): Hỏi (请问 = Xin hỏi)',
      '💋 吻 (wěn — thanh 3): Hôn',
      '',
      'Muốn nói "Tớ hỏi cậu chút nhé" (我问你一下) mà đọc kéo dài thành thanh 3 là thành "Tớ hôn cậu một cái nhé" luôn đó! 😂',
      '💾 Lưu ngay để tránh pha muối mặt khi giao tiếp tiếng Trung nha!',
      '👇 Đánh số 1 nếu bạn từng suýt nhầm 2 thanh 3–4 này!',
      '',
      '#Yuxivo #HocTiengTrung #CuLuaThanhDieu #HSK2 #TiengTrungGiaoTiep',
    ].join('\n'),
    firstComment: '🐼 Tập đọc nhanh 3 lần không vấp: 请问 (qǐngwèn) — 问题 (wèntí) — 吻 (wěn)!',
  },
  {
    mode: 'douyin-slang',
    badgeVi: 'TIẾNG LÓNG DOUYIN HOT • GEN Z',
    titleVi: '社恐 (shèkǒng) — Từ cửa miệng của hội hướng nội!',
    subtitleVi: 'Nghe 10 clip Douyin thì 8 clip nhắc tới 2 chữ này — bạn biết nghĩa chưa?',
    leftItem: {
      labelVi: 'VIẾT TẮT TỪ',
      zh: '社交 + 恐惧',
      pinyin: 'shèjiāo + kǒngjù',
      meaningVi: 'Giao tiếp + Sợ hãi',
    },
    rightItem: {
      labelVi: 'NGHĨA THẬT GEN Z',
      zh: '社恐',
      pinyin: 'shèkǒng',
      meaningVi: 'Hướng nội sợ giao tiếp!',
    },
    dialogueDuck: {
      zh: '今天聚会人好多，我社恐犯了！',
      pinyin: 'Jīntiān jùhuì rén hǎo duō, wǒ shèkǒng fàn le!',
      vi: 'Tiệc hôm nay đông người quá, bệnh hướng nội tớ tái phát rồi!',
    },
    dialoguePanda: {
      zh: '没事，我是社牛，你躲我后面！',
      pinyin: 'Méishì, wǒ shì shèniú, nǐ duǒ wǒ hòumiàn!',
      vi: 'Không sao, tớ là trùm hướng ngoại (社牛), cứ núp sau tớ!',
    },
    memoryTipVi: 'Cặp đôi đối lập cực hay: 社恐 (shèkǒng) = hướng nội sợ giao tiếp ↔ 社牛 (shèniú) = hướng ngoại cực mạnh!',
    hskLevel: 2,
    caption: [
      '🙈 TIẾNG LÓNG GEN Z TRUNG QUỐC: BẠN LÀ 社恐 HAY 社牛?',
      '',
      '🫣 社恐 (shèkǒng): Hướng nội, ngại chỗ đông người',
      '🦁 社牛 (shèniú): Hướng ngoại toàn phần, gặp ai cũng bắt chuyện được',
      '',
      '👇 Điểm danh bên dưới xem team Yuxivo đa số là 社恐 hay 社牛 nào! 😂',
      '',
      '#Yuxivo #TiengLongTrungQuoc #HocTiengTrung #Douyin #GenZ',
    ].join('\n'),
    firstComment: '🐼 Câu siêu hay để dùng: "我是个轻度社恐" (Wǒ shì ge qīngdù shèkǒng) = "Tớ thuộc kiểu hướng nội nhẹ thôi!"',
  },
  {
    mode: 'douyin-slang',
    badgeVi: 'TIẾNG LÓNG DOUYIN HOT • GEN Z',
    titleVi: '显眼包 (xiǎnyǎnbāo) — Khen hay chê mà ai cũng dùng?',
    subtitleVi: 'Từ khóa triệu view trên Douyin chỉ đứa bạn đi đâu cũng gây chú ý nhất nhóm!',
    leftItem: {
      labelVi: 'NGHĨA ĐEN',
      zh: '显眼 + 包',
      pinyin: 'xiǎnyǎn + bāo',
      meaningVi: 'Cái gói nổi bật đập vào mắt',
    },
    rightItem: {
      labelVi: 'NGHĨA THẬT GEN Z',
      zh: '显眼包',
      pinyin: 'xiǎnyǎnbāo',
      meaningVi: 'Cây hài, nhân vật nổi bật nhất hội!',
    },
    dialogueDuck: {
      zh: '拍照就你动作最夸张，真是个显眼包！',
      pinyin: 'Pāizhào jiù nǐ dòngzuò zuì kuāzhāng, zhēn shì ge xiǎnyǎnbāo!',
      vi: 'Chụp ảnh có mỗi ông tạo dáng lố nhất, đúng là cây hài của nhóm!',
    },
    dialoguePanda: {
      zh: '哈哈，没有我你们照片多无聊呀！',
      pinyin: 'Hāhā, méiyǒu wǒ nǐmen zhàopiàn duō wúliáo ya!',
      vi: 'Haha, không có tớ thì ảnh mấy cậu chán chết đi được!',
    },
    memoryTipVi: 'Từ này dùng trêu bạn thân cực dễ thương (giống "cây hài / nhân tố gây chú ý" ở Việt Nam), không mang ý ác đâu nhé!',
    hskLevel: 2,
    caption: [
      '🤡 TIẾNG LÓNG TRIỆU VIEW DOUYIN: 显眼包 (xiǎnyǎnbāo)!',
      '',
      'Dùng để gọi đứa bạn đi đâu cũng nổi bật, tạo dáng hài hước hoặc nói câu nào là cả nhóm cười nghiêng ngả!',
      '👇 Tag ngay "显眼包" số 1 trong nhóm bạn thân của bạn vào đây nào! 😂',
      '',
      '#Yuxivo #TiengLongTrungQuoc #HocTiengTrung #Douyin #TiengTrungGiaoTiep',
    ].join('\n'),
    firstComment: '🦆 Học thêm 1 câu cực tự nhiên: "每个宿舍都有一个显眼包" = "Phòng ký túc nào cũng có một cây hài!"',
  },
];

const CURATED_HANZI_STORIES: HanziStoryPayload[] = [
  {
    titleVi: 'Nhớ 3 chữ Hán cực dễ bằng 1 hình ảnh!',
    subtitleVi: 'Chiết tự thông minh — nhìn 5 giây nhớ cả đời không cần chép phạt!',
    themeTag: 'Đời sống hằng ngày',
    hskLevel: 1,
    items: [
      {
        char: '休',
        pinyin: 'xiū',
        meaningVi: 'Nghỉ ngơi',
        parts: [
          { radical: '亻', meaningVi: 'Người' },
          { radical: '木', meaningVi: 'Cái cây' },
        ],
        storyVi: 'Người tựa lưng vào gốc cây mát rượi → đang NGHỈ NGƠI!',
      },
      {
        char: '看',
        pinyin: 'kàn',
        meaningVi: 'Nhìn, xem',
        parts: [
          { radical: '手', meaningVi: 'Bàn tay' },
          { radical: '目', meaningVi: 'Con mắt' },
        ],
        storyVi: 'Đưa tay lên che nắng trên mắt để nhìn ra xa → NHÌN, XEM!',
      },
      {
        char: '明',
        pinyin: 'míng',
        meaningVi: 'Sáng, rõ ràng',
        parts: [
          { radical: '日', meaningVi: 'Mặt trời' },
          { radical: '月', meaningVi: 'Mặt trăng' },
        ],
        storyVi: 'Mặt trời cùng mặt trăng tỏa sáng chung → SÁNG RỰC RỠ!',
      },
    ],
    caption: [
      '✍️ BÍ KÍP NHỚ CHỮ HÁN SIÊU TỐC BẰNG CHIẾT TỰ (KHÔNG CẦN CHÉP PHẠT)!',
      '',
      '🌳 休 (xiū - nghỉ ngơi) = 亻(người) + 木(cây) → Người tựa gốc cây nghỉ ngơi',
      '👀 看 (kàn - nhìn) = 手(tay) + 目(mắt) → Đưa tay che mắt nhìn xa',
      '☀️ 明 (míng - sáng) = 日(mặt trời) + 月(mặt trăng) → Hai nguồn sáng tụ lại',
      '',
      '💾 Lưu ngay tấm thẻ này để ôn trong 5 giây — học chữ Hán kiểu chiết tự vừa vui vừa nhớ siêu dai!',
      '👇 Bạn thấy chữ nào dễ nhớ nhất trong 3 chữ trên? Comment nha!',
      '',
      '#Yuxivo #ChietTuChuHan #HocTiengTrung #NhoChuHan #HSK1',
    ].join('\n'),
    firstComment: '🐼 Ghép từ dùng ngay hôm nay: 休息 (xiūxi - nghỉ ngơi) • 看书 (kànshū - đọc sách) • 明天 (míngtiān - ngày mai)!',
  },
  {
    titleVi: '3 chữ Hán bộ Mộc (木) — nhìn là hiểu ngay!',
    subtitleVi: 'Chỉ cần nhớ 1 chữ 木 (cây), suy ra ngay cả một khu rừng chữ Hán!',
    themeTag: 'Bộ Mộc (木)',
    hskLevel: 1,
    items: [
      {
        char: '林',
        pinyin: 'lín',
        meaningVi: 'Rừng nhỏ',
        parts: [
          { radical: '木', meaningVi: 'Cây' },
          { radical: '木', meaningVi: 'Cây' },
        ],
        storyVi: 'Hai cái cây mọc cạnh nhau tạo thành một RỪNG CÂY nhỏ!',
      },
      {
        char: '森',
        pinyin: 'sēn',
        meaningVi: 'Rừng rậm',
        parts: [
          { radical: '木', meaningVi: 'Cây' },
          { radical: '林', meaningVi: 'Rừng nhỏ' },
        ],
        storyVi: 'Ba cái cây xếp dày đặc khắp nơi → RỪNG RẬM rạp!',
      },
      {
        char: '本',
        pinyin: 'běn',
        meaningVi: 'Gốc rễ, quyển',
        parts: [
          { radical: '木', meaningVi: 'Cây' },
          { radical: '一', meaningVi: 'Gạch dưới gốc' },
        ],
        storyVi: 'Đánh dấu 1 nét ngang ngay dưới thân cây → chỉ phần GỐC RỄ!',
      },
    ],
    caption: [
      '🌲 HỌC 1 BIẾT 3: CẢ KHU RỪNG CHỮ HÁN CHỈ TỪ 1 CHỮ 木 (mù - CÂY)!',
      '',
      '🌳 林 (lín): 2 cây → Rừng nhỏ',
      '🌲 森 (sēn): 3 cây → Rừng rậm (森林 sēnlín = rừng rậm)',
      '📖 本 (běn): gạch ngang dưới gốc cây → Gốc rễ / quyển sách (一本书)',
      '',
      '💾 Lưu lại ngay để mỗi lần gặp chữ có bộ 木 là đoán được nghĩa liền nha!',
      '👇 Đố bạn: Nếu gạch ngang đặt trên NGỌN cây (末 mò) thì nghĩa là gì?',
      '',
      '#Yuxivo #ChietTuChuHan #HocTiengTrung #NhoChuHan #HSK1',
    ].join('\n'),
    firstComment: '🦆 Bật mí câu đố: 末 (mò) có nét dài ở ngọn cây nghĩa là NGỌN / CUỐI CÙNG (ví dụ 周末 zhōumò = cuối tuần)!',
  },
  {
    titleVi: '3 chữ Hán về Gia đình & Tình cảm nhớ 1 lần ăn ngay!',
    subtitleVi: 'Mỗi chữ Hán là một câu chuyện nhỏ siêu dễ thương của người xưa!',
    themeTag: 'Gia đình & Cảm xúc',
    hskLevel: 1,
    items: [
      {
        char: '好',
        pinyin: 'hǎo',
        meaningVi: 'Tốt, đẹp',
        parts: [
          { radical: '女', meaningVi: 'Phụ nữ' },
          { radical: '子', meaningVi: 'Con cái' },
        ],
        storyVi: 'Người mẹ ôm con trong vòng tay → điều TỐT ĐẸP nhất đời!',
      },
      {
        char: '安',
        pinyin: 'ān',
        meaningVi: 'Bình an, yên ổn',
        parts: [
          { radical: '宀', meaningVi: 'Mái nhà' },
          { radical: '女', meaningVi: 'Phụ nữ' },
        ],
        storyVi: 'Có mái nhà ấm êm che chở cho người thân → BÌNH AN!',
      },
      {
        char: '想',
        pinyin: 'xiǎng',
        meaningVi: 'Nhớ, suy nghĩ',
        parts: [
          { radical: '相', meaningVi: 'Hình dáng' },
          { radical: '心', meaningVi: 'Trái tim' },
        ],
        storyVi: 'Hình bóng ai đó luôn nằm trong trái tim → NHỚ NHUNG, SUY NGHĨ!',
      },
    ],
    caption: [
      '💛 3 CHỮ HÁN NGỌT NGÀO NHẤT — NHÌN CHIẾT TỰ LÀ NHỚ NGAY!',
      '',
      '🥰 好 (hǎo - tốt đẹp) = 女 + 子',
      '🏠 安 (ān - bình an) = 宀(mái nhà) + 女',
      '💭 想 (xiǎng - nhớ) = 相(hình bóng) + 心(trái tim)',
      '',
      '💾 Lưu tấm thẻ này để thấy chữ Hán thực ra cực kỳ có hồn chứ không hề đáng sợ nhé!',
      '👇 Bạn muốn Yuxivo chiết tự chữ Hán nào tiếp theo? Comment bên dưới nha!',
      '',
      '#Yuxivo #ChietTuChuHan #HocTiengTrung #NhoChuHan #HSK1',
    ].join('\n'),
    firstComment: '🐼 Ghép câu siêu tình cảm: 我很想你 (Wǒ hěn xiǎng nǐ) = Tớ rất nhớ cậu! 晚安 (Wǎn’ān) = Chúc ngủ ngon (bình an buổi tối)!',
  },
];

const CURATED_NATIVE_SCRIPTS: NativeVsTextbookScript[] = [
  {
    hskLevel: 1,
    titleVi: 'Đừng nói tiếng Trung như sách giáo khoa nữa! 4 câu bản xứ dùng thật',
    hookBannerVi: 'Người Trung ngoài đời KHÔNG nói thế này — xem 4 câu bản xứ hay dùng nhất!',
    items: [
      {
        situationVi: 'Khi hỏi thăm bạn thân',
        textbookZh: '你好吗？',
        textbookPinyin: 'Nǐ hǎo ma?',
        textbookVi: 'Bạn có khỏe không?',
        textbookNoteVi: 'Quá trang trọng, ít ai hỏi bạn thân thế này',
        nativeZh: '最近咋样？',
        nativePinyin: 'Zuìjìn zǎyàng?',
        nativeVi: 'Dạo này sao rồi? (Siêu tự nhiên!)',
      },
      {
        situationVi: 'Khi cảm ơn bạn bè',
        textbookZh: '非常感谢你。',
        textbookPinyin: 'Fēicháng gǎnxiè nǐ.',
        textbookVi: 'Vô cùng cảm ơn bạn.',
        textbookNoteVi: 'Nghe hơi cứng như phát biểu trên sân khấu',
        nativeZh: '谢啦，太够意思了！',
        nativePinyin: 'Xiè la, tài gòuyìsi le!',
        nativeVi: 'Cảm ơn nha, đỉnh quá đi!',
      },
      {
        situationVi: 'Khi đáp lại "Không có gì"',
        textbookZh: '不用客气。',
        textbookPinyin: 'Bú yòng kèqi.',
        textbookVi: 'Không cần khách sáo.',
        textbookNoteVi: 'Chuẩn sách nhưng nghe hơi khách sáo',
        nativeZh: '没事儿，小事一桩！',
        nativePinyin: 'Méishìr, xiǎoshì yì zhuāng!',
        nativeVi: 'Có gì đâu, chuyện nhỏ xíu ấy mà!',
      },
      {
        situationVi: 'Khi chào tạm biệt bạn',
        textbookZh: '再见！',
        textbookPinyin: 'Zàijiàn!',
        textbookVi: 'Tạm biệt!',
        textbookNoteVi: 'Dùng với sếp/thầy cô thì hợp hơn',
        nativeZh: '先走啦，回头见！',
        nativePinyin: 'Xiān zǒu la, huítóu jiàn!',
        nativeVi: 'Tớ về trước nha, hôm khác gặp lại!',
      },
    ],
    caption: [
      '🔥 SÁCH GIÁO KHOA VS. NGƯỜI TRUNG NÓI THẬT NGOÀI ĐỜI!',
      '',
      '🔥 Nói kiểu sách giáo khoa thì đúng ngữ pháp, nhưng người Trung nghe là biết ngay mới học!',
      '',
      '👀 Xem hết 25 giây để xem câu số 4 người bản xứ đổi cách nói "đỉnh" cỡ nào nha — bạn đang dùng mấy câu trong số này? Comment bên dưới cho Yuxivo biết nhé!',
      '',
      '💾 Lưu lại xem 2 lần để giao tiếp tự nhiên như người bản xứ nha!',
      '👇 Bạn đã từng dùng câu nào bên cột "Bản xứ" chưa? Comment số 1–4 nhé!',
      '',
      '#Yuxivo #TiengTrungGiaoTiep #HocTiengTrung #TiengTrungBanXu #HSK1',
    ].join('\n'),
    firstComment: '🦆 Mẹo hay: Chữ 咋样 (zǎyàng) là khẩu ngữ thân mật của 怎么样 (zěnmeyàng) — dùng với bạn bè nghe cực kỳ "chất" bản xứ luôn!',
  },
  {
    hskLevel: 2,
    titleVi: '4 câu khẩu ngữ đi ăn uống, mua sắm người Trung nói mỗi ngày!',
    hookBannerVi: 'Học 4 câu bản xứ này — đi quán ăn hay mua đồ ở Trung Quốc cực tự tin!',
    items: [
      {
        situationVi: 'Khi muốn gọi tính tiền',
        textbookZh: '请给我账单。',
        textbookPinyin: 'Qǐng gěi wǒ zhàngdān.',
        textbookVi: 'Vui lòng đưa tôi hóa đơn.',
        textbookNoteVi: 'Dịch sát tiếng Anh, quán bình dân ít dùng',
        nativeZh: '老板，买单！',
        nativePinyin: 'Lǎobǎn, mǎidān!',
        nativeVi: 'Anh/chị chủ ơi, tính tiền ạ!',
      },
      {
        situationVi: 'Khi khen món ăn siêu ngon',
        textbookZh: '这个菜很好吃。',
        textbookPinyin: 'Zhège cài hěn hǎochī.',
        textbookVi: 'Món ăn này rất ngon.',
        textbookNoteVi: 'Đúng ngữ pháp nhưng hơi nhạt cảm xúc',
        nativeZh: '这也太香了吧！',
        nativePinyin: 'Zhè yě tài xiāng le ba!',
        nativeVi: 'Trời ơi thơm ngon xỉu luôn!',
      },
      {
        situationVi: 'Khi hỏi giảm giá nhẹ',
        textbookZh: '可以便宜一点吗？',
        textbookPinyin: 'Kěyǐ piányi yìdiǎn ma?',
        textbookVi: 'Có thể rẻ hơn một chút không?',
        textbookNoteVi: 'Ổn, nhưng người bản xứ nói gọn hơn nhiều',
        nativeZh: '老板，少算点呗！',
        nativePinyin: 'Lǎobǎn, shǎo suàn diǎn bei!',
        nativeVi: 'Chủ quán ơi, bớt xíu đi mà!',
      },
      {
        situationVi: 'Khi từ chối khéo không mua',
        textbookZh: '我不要买这个。',
        textbookPinyin: 'Wǒ bú yào mǎi zhège.',
        textbookVi: 'Tôi không muốn mua cái này.',
        textbookNoteVi: 'Nghe hơi thẳng và dễ gây mất lòng',
        nativeZh: '我先随便看看哈。',
        nativePinyin: 'Wǒ xiān suíbiàn kànkan ha.',
        nativeVi: 'Em xem dạo quanh trước đã nha!',
      },
    ],
    caption: [
      '🍜 SÁCH GIÁO KHOA VS. BẢN XỨ: 4 CÂU ĐI ĂN & MUA SẮM CỰC TỰ NHIÊN!',
      '',
      '🍜 Đi ăn hay mua đồ ở Trung Quốc mà nói y chang sách giáo khoa là nghe "cứng đơ" liền!',
      '',
      '👇 Xem tới câu số 4 để biết cách từ chối khéo cực tự nhiên của người bản xứ — lưu lại kẻo đi du lịch quên mất nha!',
      '',
      '💾 Lưu gấp để lần sau đi ăn lẩu, gọi trà sữa hay du lịch Trung Quốc bật ra ngay nhé!',
      '👇 Bạn thích câu nào nhất trong 4 câu trên?',
      '',
      '#Yuxivo #TiengTrungGiaoTiep #HocTiengTrung #KhauNguTiengTrung #HSK2',
    ].join('\n'),
    firstComment: '🐼 Chú ý chữ 哈 (ha) ở cuối câu "我先随便看看哈" giúp giọng điệu mềm mại, thân thiện hơn hẳn đó!',
  },
];

const CURATED_REFLEX_SCRIPTS: ReflexChallengeScript[] = [
  {
    hskLevel: 1,
    titleVi: 'Thử thách phản xạ 3 giây: Bạn nói được mấy câu trên 3?',
    hookBannerVi: 'Phản xạ tiếng Trung trong 3 giây — KHÔNG tra từ điển, test ngay!',
    items: [
      {
        promptVi: 'Đợi tớ năm phút nhé!',
        hintVi: 'Gợi ý: 等 (đợi) + 五分钟',
        answerZh: '等我五分钟！',
        answerPinyin: 'Děng wǒ wǔ fēnzhōng!',
        answerVi: 'Đợi tớ năm phút nhé!',
      },
      {
        promptVi: 'Cho một ly trà sữa nửa đường không đá!',
        hintVi: 'Gợi ý: 半糖 (nửa đường) + 去冰',
        answerZh: '一杯奶茶，半糖去冰！',
        answerPinyin: 'Yì bēi nǎichá, bàntáng qùbīng!',
        answerVi: 'Một ly trà sữa, nửa đường không đá!',
      },
      {
        promptVi: 'Hôm nay cậu mệt không?',
        hintVi: 'Gợi ý: 今天 + 累 (mệt)',
        answerZh: '你今天累不累？',
        answerPinyin: 'Nǐ jīntiān lèi bu lèi?',
        answerVi: 'Hôm nay cậu mệt không?',
      },
    ],
    caption: [
      '⚡ THỬ THÁCH PHẢN XẠ TIẾNG TRUNG TRONG 3 GIÂY — BẠN ĐÚNG MẤY CÂU?',
      '',
      '⏱️ Luật chơi: Không tra từ điển, bật ra đáp án tiếng Trung trước khi chuông DING vang lên! Câu số 2 rất nhiều bạn HSK 2 bị khựng đó — comment thật lòng điểm 1/3, 2/3 hay 3/3 bên dưới nha!',
      '',
      '👇 Thành thật comment điểm của bạn: 1/3, 2/3 hay 3/3 đỉnh nóc nào! 🔥',
      '',
      '#Yuxivo #ThuThachTiengTrung #PhanXaTiengTrung #HocTiengTrung #HSK1',
    ].join('\n'),
    firstComment: '🐼 Ghi nhớ mẫu câu hỏi "A 不 A": 累不累 (mệt không?), 忙不忙 (bận không?), 饿不饿 (đói không?) — nói cực tự nhiên luôn!',
  },
  {
    hskLevel: 2,
    titleVi: 'Phản xạ 3 giây đời sống: Đố bạn bật ra kịp 3 câu này!',
    hookBannerVi: '3 tình huống gặp mỗi ngày — bạn bật ra tiếng Trung trong 3 giây được không?',
    items: [
      {
        promptVi: 'Tớ đang trên đường tới rồi!',
        hintVi: 'Gợi ý: 在路上 (trên đường)',
        answerZh: '我在路上了！',
        answerPinyin: 'Wǒ zài lùshang le!',
        answerVi: 'Tớ đang trên đường tới rồi!',
      },
      {
        promptVi: 'Trưa nay ăn gì bây giờ?',
        hintVi: 'Gợi ý: 中午 (buổi trưa) + 吃什么',
        answerZh: '中午吃什么好呢？',
        answerPinyin: 'Zhōngwǔ chī shénme hǎo ne?',
        answerVi: 'Trưa nay ăn gì bây giờ nhỉ?',
      },
      {
        promptVi: 'Không vội đâu, cứ từ từ nhé!',
        hintVi: 'Gợi ý: 别着急 (đừng vội) + 慢慢来',
        answerZh: '别着急，慢慢来！',
        answerPinyin: 'Bié zháojí, mànmàn lái!',
        answerVi: 'Đừng vội, cứ từ từ làm nhé!',
      },
    ],
    caption: [
      '⚡ PHẢN XẠ TIẾNG TRUNG 3 GIÂY — 3 CÂU DÙNG MỖI NGÀY!',
      '',
      '⏱️ 3 câu giao tiếp gặp mỗi ngày — bạn có bật ra kịp trong 3 giây mà không cần suy nghĩ không? Comment điểm thật lòng 1/3 – 3/3 bên dưới nhé!',
      '',
      '💾 Lưu lại tập nói theo giọng Gấu & Vịt 2 lượt là nhớ nằm lòng luôn!',
      '👇 Bạn kịp phản xạ mấy câu trước khi hết 3 giây? Khoe điểm bên dưới nha!',
      '',
      '#Yuxivo #PhanXaTiengTrung #HocTiengTrung #TiengTrungGiaoTiep #HSK2',
    ].join('\n'),
    firstComment: '🦆 Câu #1 "我在路上了！" (Wǒ zài lùshang le!) là câu kinh điển nhất mỗi lần hẹn bạn đi ăn mà... mới vừa ra khỏi cửa 😂',
  },
];

export async function generateSlangTrapWithAi(
  askJson: AskJsonFn,
  options: { recentTitles?: string[]; preferMode?: 'tone-trap' | 'douyin-slang' } = {},
): Promise<SlangTrapPayload> {
  const mode = options.preferMode ?? (Math.random() < 0.5 ? 'tone-trap' : 'douyin-slang');
  const recent = (options.recentTitles ?? []).slice(0, 12);

  const prompt = `Tạo 1 bài ảnh thẻ siêu hài hước, dễ nhớ cho Fanpage "Học Tiếng Trung cùng Yuxivo" (2 nhân vật Gấu Trúc 🐼 & Vịt Trắng 🦆).
Chế độ bắt buộc: "${mode}" (${
    mode === 'tone-trap'
      ? 'CÚ LỪA THANH ĐIỆU / CẶP TỪ DỄ NHẦM: 2 từ tiếng Trung phát âm gần giống nhau chỉ khác thanh điệu hoặc 1 âm, đọc nhầm gây hiểu lầm cười xỉu (vd: 买/卖, 熊猫/胸毛, 汤/糖, 眼睛/眼镜, 练习/联系...)'
      : 'TIẾNG LÓNG DOUYIN / GEN Z TRUNG QUỐC: 1 cụm từ hot mạng Trung Quốc (vd: 躺平, 内卷, 上头, 破防, 摸鱼, 真香, 绝绝子, 佛系...) so sánh nghĩa đen vs nghĩa thật Gen Z'
  }).
TUYỆT ĐỐI tránh trùng với các bài gần đây: ${recent.join(' | ') || 'chưa có'}.
KHÔNG gắn link app/website vào caption hay firstComment.

Trả về JSON duy nhất:
{
  "mode": "${mode}",
  "badgeVi": "${mode === 'tone-trap' ? 'CÚ LỪA THANH ĐIỆU • HSK 1-2' : 'TIẾNG LÓNG DOUYIN HOT • GEN Z'}",
  "titleVi": "Tiêu đề ngắn gây tò mò hài hước <= 58 ký tự",
  "subtitleVi": "Dòng phụ <= 72 ký tự",
  "leftItem": { "labelVi": "Nhãn ngắn <= 22 ký tự", "zh": "2-4 chữ Hán", "pinyin": "pinyin chuẩn", "meaningVi": "Nghĩa ngắn <= 24 ký tự" },
  "rightItem": { "labelVi": "Nhãn ngắn <= 22 ký tự", "zh": "2-4 chữ Hán", "pinyin": "pinyin chuẩn", "meaningVi": "Nghĩa ngắn <= 24 ký tự" },
  "dialogueDuck": { "zh": "Câu thoại ngắn 6-14 chữ Hán của Vịt Trắng", "pinyin": "pinyin chuẩn", "vi": "Dịch Việt dí dỏm" },
  "dialoguePanda": { "zh": "Câu thoại đáp trả hài hước 6-14 chữ Hán của Gấu Trúc", "pinyin": "pinyin chuẩn", "vi": "Dịch Việt dí dỏm" },
  "memoryTipVi": "Mẹo nhớ nhanh 1 câu <= 110 ký tự",
  "hskLevel": 2,
  "caption": "Caption Facebook vui nhộn có CTA kéo tag bạn & comment + hashtag #Yuxivo #HocTiengTrung (KHÔNG link app)",
  "firstComment": "Comment đầu tiên mở rộng thêm 1 ví dụ hay (KHÔNG link app)"
}`;

  const ai = await askJson<SlangTrapPayload>(
    prompt,
    'Bạn là giáo viên tiếng Trung trẻ trung, cực có duyên, chuyên làm nội dung cú lừa thanh điệu và tiếng lóng Douyin triệu view.',
  );

  if (
    ai &&
    ai.titleVi &&
    ai.leftItem?.zh &&
    ai.rightItem?.zh &&
    ai.dialogueDuck?.zh &&
    ai.dialoguePanda?.zh &&
    ai.caption
  ) {
    return { ...ai, mode, hskLevel: Number(ai.hskLevel) || 2 };
  }

  const recentSet = new Set(recent.map((t) => t.toLowerCase()));
  return (
    CURATED_SLANG_TRAPS.find((c) => c.mode === mode && !recentSet.has(c.titleVi.toLowerCase())) ??
    CURATED_SLANG_TRAPS.find((c) => !recentSet.has(c.titleVi.toLowerCase())) ??
    CURATED_SLANG_TRAPS[0]
  );
}

export async function generateHanziStoryWithAi(
  askJson: AskJsonFn,
  options: { recentTitles?: string[]; hskLevel?: number } = {},
): Promise<HanziStoryPayload> {
  const level = options.hskLevel ?? 1;
  const recent = (options.recentTitles ?? []).slice(0, 12);

  const prompt = `Tạo 1 thẻ ảnh "Nhớ Chữ Hán Siêu Tốc Qua Chiết Tự" gồm ĐÚNG 3 chữ Hán hội ý/hình thanh cực dễ hiểu (HSK ${level}–${Math.min(3, level + 1)}) cho Fanpage "Học Tiếng Trung cùng Yuxivo".
Ví dụ kiểu chiết tự chính xác: 休 = 亻+木, 看 = 手+目, 明 = 日+月, 家 = 宀+豕, 尖 = 小+大, 拿 = 合+手, 鲜 = 鱼+羊, 歪 = 不+正, 尘 = 小+土, 笔 = 竹+毛, 泪 = 氵+目, 闪 = 门+人, 坐 = 人+人+土...
YÊU CẦU:
1. Chiết tự PHẢI chính xác bộ thủ/thành phần thật của chữ Hán (không bịa sai cấu tạo chữ).
2. Mỗi chữ có đúng 2 thành phần (hoặc 3 nếu cần) và 1 câu chuyện liên tưởng siêu ngắn dễ nhớ (<= 75 ký tự).
3. Tránh trùng các bài gần đây: ${recent.join(' | ') || 'chưa có'}.
4. KHÔNG link app/website.

Trả về JSON duy nhất:
{
  "titleVi": "Tiêu đề ngắn <= 52 ký tự",
  "subtitleVi": "Dòng phụ <= 70 ký tự",
  "themeTag": "Chủ đề ngắn <= 24 ký tự",
  "hskLevel": ${level},
  "items": [
    {
      "char": "1 chữ Hán",
      "pinyin": "pinyin chuẩn",
      "meaningVi": "Nghĩa ngắn <= 18 ký tự",
      "parts": [
        { "radical": "bộ 1", "meaningVi": "nghĩa ngắn <= 14 ký tự" },
        { "radical": "bộ 2", "meaningVi": "nghĩa ngắn <= 14 ký tự" }
      ],
      "storyVi": "Câu liên tưởng siêu dễ nhớ <= 78 ký tự"
    }
  ],
  "caption": "Caption Facebook liệt kê 3 chữ + CTA lưu bài & comment + hashtag #Yuxivo #ChietTuChuHan #HocTiengTrung (KHÔNG link app)",
  "firstComment": "Comment đầu tiên gợi ý 3 từ ghép ứng dụng ngay (KHÔNG link app)"
}`;

  const ai = await askJson<HanziStoryPayload>(
    prompt,
    'Bạn là chuyên gia sư phạm Hán tự, giảng giải chiết tự chữ Hán chính xác, sinh động, ngắn gọn dễ nhớ.',
  );

  if (
    ai &&
    ai.titleVi &&
    Array.isArray(ai.items) &&
    ai.items.length >= 3 &&
    ai.items.slice(0, 3).every((it) => it.char && it.pinyin && it.meaningVi && Array.isArray(it.parts) && it.parts.length >= 2)
  ) {
    return {
      ...ai,
      hskLevel: Number(ai.hskLevel) || level,
      items: ai.items.slice(0, 3),
    };
  }

  const recentSet = new Set(recent.map((t) => t.toLowerCase()));
  return (
    CURATED_HANZI_STORIES.find((c) => !recentSet.has(c.titleVi.toLowerCase())) ??
    CURATED_HANZI_STORIES[0]
  );
}

export async function generateNativeVsTextbookWithAi(
  askJson: AskJsonFn,
  options: { recentTitles?: string[]; hskLevel?: number } = {},
): Promise<NativeVsTextbookScript> {
  const level = options.hskLevel ?? 2;
  const recent = (options.recentTitles ?? []).slice(0, 12);

  const prompt = `Tạo kịch bản Reels 28 giây "Sách Giáo Khoa vs. Người Trung Nói Thật" gồm ĐÚNG 4 cặp câu giao tiếp đời sống cực hay (HSK 1–${Math.min(3, level + 1)}) cho Fanpage "Học Tiếng Trung cùng Yuxivo".
Mỗi cặp gồm:
- 1 câu kiểu Sách giáo khoa (hơi cứng/khách sáo, Gấu Trúc đọc)
- 1 câu Người Trung nói thật ngoài đời (ngắn gọn, tự nhiên, cực hay dùng trên phim/Douyin, Vịt Trắng đọc)
Tránh trùng bài gần đây: ${recent.join(' | ') || 'chưa có'}.
KHÔNG link app/website.

Trả về JSON duy nhất:
{
  "hskLevel": ${level},
  "titleVi": "Tiêu đề cuốn hút <= 68 ký tự",
  "hookBannerVi": "Câu hook in đỉnh video <= 76 ký tự",
  "items": [
    {
      "situationVi": "Tình huống ngắn <= 30 ký tự (vd: Khi khen món ăn ngon)",
      "textbookZh": "3-8 chữ Hán kiểu sách giáo khoa",
      "textbookPinyin": "pinyin chuẩn",
      "textbookVi": "Nghĩa tiếng Việt ngắn gọn của câu sách giáo khoa <= 38 ký tự",
      "textbookNoteVi": "Ghi chú ngắn <= 42 ký tự",
      "nativeZh": "3-9 chữ Hán bản xứ nói thật",
      "nativePinyin": "pinyin chuẩn",
      "nativeVi": "Nghĩa tiếng Việt tự nhiên <= 42 ký tự"
    }
  ],
  "caption": "Caption Facebook/TikTok CỰC NGẮN (2-3 dòng hook tò mò, TUYỆT ĐỐI KHÔNG spoil/liệt kê đáp án để giữ người xem tới giây cuối) + CTA comment câu hay dùng nhất + hashtag #Yuxivo #TiengTrungGiaoTiep #HocTiengTrung (KHÔNG link app)",
  "firstComment": "Comment đầu tiên giải thích 1 điểm khẩu ngữ cực đắt giá trong video (KHÔNG link app)"
}`;

  const ai = await askJson<NativeVsTextbookScript>(
    prompt,
    'Bạn là giáo viên khẩu ngữ tiếng Trung sống lâu năm tại Trung Quốc, cực am hiểu cách nói tự nhiên hàng ngày của người bản xứ.',
  );

  if (
    ai &&
    ai.titleVi &&
    Array.isArray(ai.items) &&
    ai.items.length >= 4 &&
    ai.items.slice(0, 4).every((it) => it.situationVi && it.textbookZh && it.nativeZh && it.nativePinyin && it.nativeVi)
  ) {
    return {
      ...ai,
      hskLevel: Number(ai.hskLevel) || level,
      items: ai.items.slice(0, 4),
    };
  }

  const recentSet = new Set(recent.map((t) => t.toLowerCase()));
  return (
    CURATED_NATIVE_SCRIPTS.find((c) => !recentSet.has(c.titleVi.toLowerCase())) ??
    CURATED_NATIVE_SCRIPTS[0]
  );
}

export async function generateReflexChallengeWithAi(
  askJson: AskJsonFn,
  options: { recentTitles?: string[]; hskLevel?: number } = {},
): Promise<ReflexChallengeScript> {
  const level = options.hskLevel ?? 1;
  const recent = (options.recentTitles ?? []).slice(0, 12);

  const prompt = `Tạo kịch bản Reels 30 giây "Thử Thách Phản Xạ Tiếng Trung Trong 3 Giây" gồm ĐÚNG 3 tình huống giao tiếp đời sống gần gũi (HSK ${level}–${Math.min(3, level + 1)}) cho Fanpage "Học Tiếng Trung cùng Yuxivo".
Người xem đọc câu tiếng Việt → đếm ngược 3..2..1 → hiện đáp án tiếng Trung ngắn gọn (4–10 chữ Hán) + đọc 2 giọng Nam/Nữ.
Tránh trùng bài gần đây: ${recent.join(' | ') || 'chưa có'}.
KHÔNG link app/website.

Trả về JSON duy nhất:
{
  "hskLevel": ${level},
  "titleVi": "Tiêu đề ngắn kích thích thử sức <= 66 ký tự",
  "hookBannerVi": "Câu hook in đỉnh video <= 76 ký tự",
  "items": [
    {
      "promptVi": "Câu tiếng Việt cần phản xạ <= 44 ký tự",
      "hintVi": "Gợi ý 1-2 từ khóa ngắn <= 36 ký tự",
      "answerZh": "4-10 chữ Hán chuẩn tự nhiên",
      "answerPinyin": "pinyin chuẩn có dấu thanh",
      "answerVi": "Nghĩa tiếng Việt khớp prompt <= 44 ký tự"
    }
  ],
  "caption": "Caption Facebook/TikTok CỰC NGẮN (2-3 dòng kích thích thử sức, TUYỆT ĐỐI KHÔNG spoil/ghi đáp án trong caption để tăng thời gian xem hết video) + CTA comment điểm 1/3 - 3/3 + hashtag #Yuxivo #PhanXaTiengTrung #HocTiengTrung (KHÔNG link app)",
  "firstComment": "Comment đầu tiên chia sẻ 1 mẫu câu mở rộng siêu dùng (KHÔNG link app)"
}`;

  const ai = await askJson<ReflexChallengeScript>(
    prompt,
    'Bạn là giáo viên luyện phản xạ giao tiếp tiếng Trung năng động, đặt tình huống cực thực tế và dễ áp dụng.',
  );

  if (
    ai &&
    ai.titleVi &&
    Array.isArray(ai.items) &&
    ai.items.length >= 3 &&
    ai.items.slice(0, 3).every((it) => it.promptVi && it.answerZh && it.answerPinyin && it.answerVi)
  ) {
    return {
      ...ai,
      hskLevel: Number(ai.hskLevel) || level,
      items: ai.items.slice(0, 3),
    };
  }

  const recentSet = new Set(recent.map((t) => t.toLowerCase()));
  return (
    CURATED_REFLEX_SCRIPTS.find((c) => !recentSet.has(c.titleVi.toLowerCase())) ??
    CURATED_REFLEX_SCRIPTS[0]
  );
}
