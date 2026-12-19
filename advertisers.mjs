// Each entry links to the brand's own contact, publisher program or documentation.
// Keep these independent of the streamer payout schedule and monetary ledger.
export const DIRECTORY_DATE = "19.12.2026";
export const groups = [
  {
    id: "direct", label: "🤝 Прямая реклама", title: "Кому предложить ролик",
    intro: "Начни с примера клипа, охватов и стран аудитории. Заранее согласуй цену, срок и права на исходник.",
    entries: [
      ["Playerok", "reklama@playerok.com · предложи интеграцию в игровой канал.", "playerok.com/contacts"],
      ["PayGame", "Ролик с логотипом и ссылкой для TikTok, пост в Telegram или VK, обзор на YouTube.", "pp.paygame.ru/"],
      ["PlayGate", "Игры и пополнения. В форме выбери «Блогер или СМИ».", "playgate.store/sotrudnichestvo"],
      ["HYPERPC", "marketing@hyperpc.ru · предложения о совместном продвижении ПК.", "hyperpc.ru/contacts"],
      ["CopyBanner", "Биржа баннеров для нарезок. Проверь лимит задания и какие просмотры засчитывают.", "copybanner.com/"],
    ],
  },
  {
    id: "steam", label: "🎮 Игры и Steam", title: "Ключи и пополнения Steam",
    intro: "Здесь считают покупки по ссылке. Для каждой площадки уточни срок учёта заказа и правила возвратов.",
    entries: [
      ["GGSEL", "Процент с продаж. Для отдельной интеграции можно написать на pr@ggsel.net.", "ggsel.net/how"],
      ["Plati.Market", "Ссылка на товар или целый раздел. Комиссия зависит от покупки.", "plati.market/partners/"],
      ["iwillplay", "Пополнение Steam. Подключение напрямую или через Admitad. Учитывают заказы в течение 30 дней после клика.", "iwillplay.ru/affiliate-program"],
      ["ИгроМагаз", "Ссылки и баннеры игр. Проверь, подходит ли твоя площадка.", "www.igromagaz.ru/partners/about.php"],
    ],
  },
  {
    id: "keys", label: "🌍 Магазины игр", title: "Международные магазины игр",
    intro: "Сверь страну автора, способ вывода и регион активации ключа для зрителей.",
    entries: [
      ["Eneba", "Заявка для авторов и владельцев сайтов. В кабинете есть отчёты по продажам.", "www.eneba.com/become-affiliate"],
      ["Fanatical", "Ключи и наборы игр. Сравни условия для авторов и программу через Awin.", "www.fanatical.com/en/affiliates"],
      ["KeysForGamers", "Персональная ссылка из аккаунта для аудитории твоего сообщества.", "keysforgamers.com/ru/site/affiliate"],
    ],
  },
  {
    id: "shops", label: "🛍 Товары и сети", title: "Обзоры и подборки товаров",
    intro: "Для ролика про сетап можно собрать подборку техники. Проверь, какие товары участвуют и где разрешены ссылки.",
    entries: [
      ["Ozon", "Тренды Pro. Заказы по ссылкам из обзоров и коротких роликов.", "www.ozon.ru/bloggers"],
      ["Яндекс Маркет", "Рекомендации товаров. Проверь условия вознаграждения за покупку.", "affiliate.market.yandex.ru/"],
      ["Admitad", "Сеть программ. Отфильтруй предложения, где разрешён твой источник переходов.", "www.admitad.ru/affiliates/"],
      ["ePN", "Партнёрские ссылки для блога. Условия зависят от магазина.", "epn.bz/ru/info/monetization/traffic-monetization/blog-monetization/"],
    ],
  },
  {
    id: "social", label: "💬 Блоги и каналы", title: "Если у тебя есть свой канал",
    intro: "Для размещения рекламы подготовь статистику постов. У реферальных программ другие правила начисления.",
    entries: [
      ["РСЯ", "Подключение каналов Telegram и MAX. Группы и боты не подходят.", "yandex.ru/support/partner/ru/messengers/add-channel"],
      ["Telega.in", "Посты в Telegram. Инструкция для админов по маркировке размещений.", "telega.in/blog/avtomaticheskaya-markirovka-admin"],
      ["Perfluence", "Регистрация блогера или Telegram-канала для работы с брендами.", "perfluence.net/blogger_registration"],
      ["EPICSTARS", "Биржа размещений. Добавь площадку и проверь требования к блогу.", "ru.epicstars.com/birzha-blogerov/"],
      ["Boosty", "Приглашение новых авторов. В разделе «Мои доходы» есть условия и статистика.", "boosty.to/knowledge-base/ru/articles/referalnaya-programma-boosty-kak-priglasit-avtora-i-chto-vy-oba-poluchite"],
    ],
  },
  {
    id: "gear", label: "🎧 Техника", title: "Техника и игровой сетап",
    intro: "Уточни регион, условия передачи техники и запрет на работу с конкурентами. Бартер и денежный гонорар обсуждай отдельно.",
    entries: [
      ["Razer", "Программа авторов с партнёрской ссылкой. Есть условие об эксклюзивности.", "www.razer.com/creator-program"],
      ["CORSAIR", "Принимают заявки от стримеров, авторов обзоров и коротких видео.", "www.corsair.com/ww/en/s/creator-program"],
      ["HyperX", "Требования к автору и заявка на спонсорство для игрового канала.", "supportcenter.hyperx.com/articles/support/sponsorship-request/698a377260f3b846a0907867"],
      ["Logitech G", "Программа для создателей контента. Проверь доступность в своей стране.", "www.logitechg.com/en-gb/programs/creator-program"],
      ["Secretlab", "Игровые кресла и столы. Комиссия за продажи по ссылке.", "secretlab.co/pages/affiliates"],
    ],
  },
  {
    id: "games", label: "🕹 Студии игр", title: "Программы разработчиков",
    intro: "Обычно нужен собственный контент по конкретной игре. Участие само по себе не означает оплату.",
    entries: [
      ["Epic Games", "Support-A-Creator для стримеров и авторов соцсетей.", "sac.epicgames.com/overview"],
      ["Supercell", "Код Creator Boost для подходящих участников. Условия зависят от уровня.", "creators.supercell.com/"],
      ["PUBG", "Приём заявок WEST закрыт на дату проверки. Следующий набор объявят в региональных соцсетях.", "partnerhub.pubg.com/"],
      ["Мир танков", "Сотрудничество с блогерами и игровые ресурсы для контента.", "tanki.su/ru/cooperation-with-bloggers/"],
      ["World of Tanks", "Европейская программа. Роли и требования зависят от активности автора.", "worldoftanks.eu/en/contributor-guide/"],
      ["Dead by Daylight", "Амбассадоры игры. За само участие денег не платят.", "deadbydaylight.com/creator-program/"],
    ],
  },
  {
    id: "tools", label: "✂️ Монтаж и эфир", title: "Сервисы для авторов",
    intro: "Подходит для разборов монтажа и настройки стрима. Проверь, за какой тариф и срок подписки начисляют комиссию.",
    entries: [
      ["CapCut", "Для подписок Pro из США, Великобритании, Германии и Франции. Подключение через Impact.", "www.capcut.com/partners/affiliate-program"],
      ["Movavi", "Партнёрская программа видеоредактора. Сверь условия по продуктам.", "www.movavi.com/partners/affiliate-program/"],
      ["OpusClip", "Заявка для авторов, которые показывают сервис нарезки видео.", "www.opus.pro/affiliate"],
      ["Streamlabs", "Рекомендации подписки Ultra. В справке есть инструкция по подключению.", "support.streamlabs.com/hc/en-us/articles/39107211451035-About-the-Streamlabs-Ultra-Affiliate-Program"],
      ["Restream", "Реферальные ссылки на сервис трансляций сразу на несколько площадок.", "restream.io/referral-program"],
      ["OWN3D", "Комиссия за покупки оформления для стримов.", "www.own3d.tv/en/own3d-tv-partner-program/"],
    ],
  },
  {
    id: "hosting", label: "🖥 Серверы", title: "Серверы и хостинг",
    intro: "Для гайдов по игровым серверам и сайтам сообществ. Уточни, учитывают ли продление аренды.",
    entries: [
      ["BisectHosting", "Программа для стримеров, авторов и разработчиков игровых проектов.", "www.bisecthosting.com/partnerships"],
      ["GGServers", "Партнёрские рекомендации игровых серверов.", "ggservers.com/affiliates"],
      ["Host Havoc", "Комиссия с повторных оплат привлечённых клиентов.", "hosthavoc.com/affiliates"],
      ["Timeweb", "Для блогов о хостинге. Выбери вариант с вознаграждением за оплаты клиента.", "timeweb.com/ru/docs/partnerskie-programmy/"],
      ["Рег.ру", "Реферальная программа хостинга и доменов. Проверь перечень услуг.", "www.reg.ru/reseller/referral-program"],
    ],
  },
  {
    id: "sports", adult: true, label: "Букмекеры", title: "18+ · Букмекерские программы",
    intro: "Справка для взрослых. Страница программы не подтверждает право рекламировать её в клипах. Для обычных TikTok-нарезок в РФ такие размещения не подходят.",
    entries: [
      ["Winline", "NEXT GEN для стримеров. Указаны CPA, доля дохода и смешанная модель.", "nextgen.winline.ru/"],
      ["PARI", "Описание трёх моделей начисления и условий учёта клиента.", "pari.ru/pages/affiliates"],
      ["Леон", "CPA и доля дохода. Условия зависят от источника аудитории.", "partners.leon.ru/"],
      ["Лига Ставок", "Обзор условий и причин отклонения действий, включая накрутки.", "www.ligastavok.ru/help-center/articles/obzor-partnerskoj-programmy-liga-stavok-5599"],
    ],
  },
  {
    id: "igaming", adult: true, label: "Онлайн-казино", title: "18+ · Онлайн-казино",
    intro: "Только для проверки условий. В РФ организация онлайн-казино запрещена. Не размещай такую рекламу для аудитории РФ или несовершеннолетних. Пометка 18+ запрет не снимает.",
    entries: [
      ["Dragon Money", "Правила Dragon Partners исключают площадки с детской аудиторией.", "dragon4partners.com/terms-and-conditions"],
      ["1win", "В описании 1win Partners указаны CPA и доля дохода.", "1win.partners/"],
      ["PIN-UP", "Справка о CPA, доле дохода и комбинированной модели.", "pin-up.partners/how-it-works/"],
    ],
  },
];
export const advertiserCount = groups.reduce((sum, group) => sum + group.entries.length, 0);
