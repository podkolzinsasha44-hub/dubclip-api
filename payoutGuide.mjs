import { groups, advertiserCount, DIRECTORY_DATE } from "./advertisers.mjs";
// Editorial review date. Never replace this with the server clock.
export const REVIEWED = "19.12.2026";
const sources = [
  {
    id: "zloy", name: "Zloy", channel: "ZLOYnEdit",
    summary: "обновление 18 декабря",
    body: "18 декабря канал опубликовал таблицу за третью неделю декабря и ссылку на чат нарезчиков.\n\nПроверь в чате, какие форматы принимают сейчас. Срок из отчёта относится к конкретной неделе.",
    posts: [[222, "Таблица и чат"], [7, "Инструкция"]],
  },
  {
    id: "evelone", name: "Эвелон", channel: "EveloneTiktok",
    summary: "подача до 14 дней",
    body: "TikTok или Shorts. Эвелон должен быть главным героем. В описании нужны <code>#evelone</code> и <code>twitch: evelone2004</code>. Скрой рекламные баннеры.\n\nПодай ссылку в течение 14 дней после публикации. Повышенная ставка действовала только для публикаций 18–25 ноября 2026 года.",
    posts: [[4, "Правила и подача"], [63, "Сроки акции"], [64, "Отчёт за октябрь"]],
  },
  {
    id: "mokr", name: "Мокривский", channel: "mokrivskiytiktok",
    summary: "$40 за 100 тыс.",
    body: "В сообщении от 16 сентября повышенные ставки продлили на следующие месяцы.\n\n<b>По объявлению для TikTok</b>\n100 тыс. → $40\n250 тыс. → $60\n500 тыс. → $120\n1 млн → $240\n\nПеред монтажом уточни сроки подачи и требования к исходнику.",
    posts: [[11, "Объявление о ставках"]],
  },
  {
    id: "guaca", name: "Guacamolemolly", channel: "guacamolletiktok",
    summary: "$20 за 100 тыс.",
    body: "TikTok или Shorts, от 10 секунд. Марк в центре сюжета. Используй материал с 1 января 2026 года. В описании нужны <code>twitch: GUACAMOLEMOLLY</code> и <code>#guacamolemolly</code>.\n\n<b>Пороги в правилах</b>\n100 тыс. → $20 · 250 тыс. → $40\n500 тыс. → $70 · 1 млн → $100\n\nОдин ролик — одна заявка. Просмотры разных клипов не складывают.",
    posts: [[29, "Условия и заявка"], [44, "Отчёт 16 ноября"]],
  },
  {
    id: "leva", name: "Leva2k", channel: "levatiktok",
    summary: "$30 за 100 тыс.",
    body: "В объявлении от 28 мая для новых роликов приведены такие пороги.\n\n100 тыс. → $30\n250 тыс. → $50\n500 тыс. → $100\n1 млн → $200\n\nПросмотры разных видео не суммируют. В сентябре организатор предупредил об исключении каналов с провокационными клипами.",
    posts: [[18, "Ставки и подача"], [24, "Ограничения"]],
  },
  {
    id: "subo", name: "Subo", channel: "subo_narezki",
    summary: "4 000 ₽ за 100 тыс. в июле",
    body: "В июльском анонсе для TikTok, Shorts и Reels указаны пороги за один ролик.\n\n100 тыс. → 4 000 ₽\n500 тыс. → 12 000 ₽\n1 млн → 25 000 ₽\n\nКонкурс стартовал 25 июля. В ноябре канал публиковал материал для нарезок. Декабрьская ставка и остаток фонда не подтверждены.",
    posts: [[610, "Июльские условия"], [778, "Материал для клипов"]],
  },
  {
    id: "strogo", name: "Строго", channel: "strogotiktok",
    summary: "две разные программы",
    body: "<b>Общие правила</b>\nКлипу до 7 дней, стриму до 30 дней. Укажи Telegram в профиле и Twitch автора в описании. Баннеры нужно скрыть.\n\n<b>Конкурс марафона</b>\nУ него свои условия, включая таймер эфира и ссылку Twitch в начале описания. Реклама разрешена организатором именно в этом конкурсе. Проверь, ещё ли он идёт.",
    posts: [[50, "Общие правила"], [53, "Марафон"], [52, "Кто модерирует"]],
  },
  {
    id: "mell", name: "Mellstroy", channel: "mellstroytiktok",
    summary: "обязательная отметка",
    body: "С 12 сентября организаторы требуют первую строку описания в таком виде\n\n<code>TWITCH: MELLSTROY</code>\n\nПроверь требования к монтажу и форму подачи в канале. У отдельного конкурса GTA 6 уже опубликованы итоги. Не рассчитывай на его призы при новой публикации.",
    posts: [[359, "Правила и заявка"], [373, "Обновление"], [379, "Итоги конкурса"]],
  },
];

const action = (text, callback_data) => ({ text, callback_data });
const link = (text, url) => ({ text, url });
const back = action("← База выплат", "guide");
const ads = action("📣 Реклама", "guide:ads");
const menu = action("Главное меню", "main_menu");
const risk = action("⚠️ Риски и отказ", "guide:risk");
const bets = action("18+ · Ставки и игры", "guide:bets");
const check = action("📋 До публикации", "guide:check");
const calc = action("🧮 Примеры расчёта", "guide:calc");
const legal = link("Ст. 27 закона РФ", "https://www.consultant.ru/document/cons_doc_LAW_58968/542c1d26e7bf4493d8f54c8ea2edf498dd68e6b2/");
const policy = link("TikTok Ads", "https://ads.tiktok.com/resources/help/article/tiktok-ads-policy-gambling-and-games?lang=ru");
const terms = link("Как читают условия", "https://docs.affiliatecontrol.com/ru/user-guide/marketing-tools/offers/");
const card = (caption, rows) => ({ caption, replyMarkup: { inline_keyboard: rows } });


const catalog = action("📚 Каталог", "guide:catalog");
const pitch = action("✉️ Что написать", "guide:pitch");
const adults = action("Мне есть 18 · Справочник", "guide:adult");
const gamblingLaw = link("Ст. 5 · 244-ФЗ", "https://www.consultant.ru/document/cons_doc_LAW_64924/d6fb3580fbd6ef3e662688c02af241894aa7f3a6/");
function pairs(buttons) {
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return rows;
}

function categoryPage(group) {
  const lines = group.entries.map(([brand, detail]) => "<b>" + brand + "</b> · " + detail);
  const links = group.entries.map(([brand, , url]) => link(brand + " ↗", "https://" + url));
  const controls = group.adult
    ? [[legal, gamblingLaw], [action("← Раздел 18+", "guide:adult"), risk]]
    : [[pitch, calc]];
  return card(
    "<b>" + group.title + "</b> · " + DIRECTORY_DATE + "\n" + group.intro +
    "\n\n" + lines.join("\n\n") + "\n\nКнопки ↗ открывают страницы программ.",
    [...pairs(links), ...controls, [catalog, ads], [back, menu]],
  );
}

function catalogPage(adult) {
  const buttons = groups.filter(g => Boolean(g.adult) === adult)
    .map(g => action(g.label + " · " + g.entries.length, "guide:brand:" + g.id));
  if (adult) return card(
    "🔞 <b>Проверка условий · 18+</b>\n\n" +
    "Для аудитории РФ не размещай рекламу онлайн-казино. У букмекеров ограничены места показа. Обычная нарезка в TikTok не входит в перечень спортивных площадок.\n\n" +
    "Сверь страну, возраст зрителей, закон и правила площадки. Если нет подтверждения законности, откажись от заказа.",
    [...pairs(buttons), [legal, gamblingLaw], [policy, risk], [bets, catalog], [back, menu]],
  );
  return card(
    "📚 <b>Рекламодатели и программы · " + advertiserCount + "</b>\nСсылки проверены " + DIRECTORY_DATE + "\n\n" +
    "Нужна оплата за ролик? Открой «Прямая реклама». В магазинах обычно платят за покупки по ссылке. В игровых студиях возможны бонусы вместо денег.\n\n" +
    "Сначала уточни, берут ли нарезки чужих эфиров, открыты ли заявки из твоей страны и как получить выплату. Упоминание в справочнике не означает партнёрства с ClipFarm.",
    [...pairs([...buttons, bets]), [pitch, risk], [ads, back], [menu]],
  );
}

function index(channel) {
  const name = /^@?[a-zA-Z0-9_]{5,32}$/.test(channel) ? channel.replace(/^@/, "") : "knclips";
  const list = sources.map(s => `• <b>${s.name}</b> · ${s.summary}`).join("\n");
  const rows = [];
  for (let i = 0; i < sources.length; i += 2) {
    rows.push(sources.slice(i, i + 2).map(s => action(s.name, "guide:" + s.id)));
  }
  return card(
    `💰 <b>Кто платит за нарезки?</b>\nСверено по публикациям · ${REVIEWED}\n\n` +
    list + "\n\nНажми на имя, чтобы открыть условия и первоисточник. " +
    "Суммы взяты из объявлений. Уточни у организатора, открыт ли приём и какой тариф действует. ClipFarm не начисляет деньги за просмотры.",
    [...rows, [ads, bets], [check, link("Канал @" + name, "https://t.me/" + name)], [menu]],
  );
}

export function guideCommand(text) {
  const command = text.split(/\s+/, 1)[0].split("@", 1)[0].toLowerCase();
  switch (command) {
    case "/guide": case "/post1": return "guide";
    case "/ads": case "/post2": return "guide:ads";
    case "/brands": return "guide:catalog";
    case "/bets": return "guide:bets";
    default: return null;
  }
}

export function payoutPage(key, channel = "@knclips") {
  const item = sources.find(s => key === "guide:" + s.id);
  if (item) {
    const buttons = item.posts.map(([post, label]) => link(label, `https://t.me/${item.channel}/${post}`));
    return card(
      `🎬 <b>${item.name}</b> · ${REVIEWED}\n\n${item.body}\n\n` +
      "Проверь последние сообщения перед подачей. Решение принимает организатор.",
      [[buttons[0]], ...(buttons.length > 1 ? [buttons.slice(1)] : []),
        [link("Последние посты", "https://t.me/" + item.channel), check], [back, menu]],
    );
  }
  const group = groups.find(g => key === "guide:brand:" + g.id);
  if (group) return categoryPage(group);
  switch (key) {
    case "guide:catalog": return catalogPage(false);
    case "guide:adult": return catalogPage(true);
    case "guide:pitch":
      return card(
        "✉️ <b>Предложение рекламодателю</b>\nЗамени скобки и приложи ссылку на лучший ролик.\n\n" +
        "<code>Здравствуйте! Веду [канал] про [игра]. У последних 10 роликов медиана [число] просмотров, основная аудитория из [страны]. Пример — [ссылка].\n\n" +
        "Предлагаю [формат] на [дата] за [сумма]. Подходит ли вам такой формат? Какие требования к ролику и отчёту?</code>\n\n" +
        "До монтажа обсуди срок оплаты, маркировку, правки и права на повторное использование видео.",
        [[catalog, check], [ads, risk], [back, menu]],
      );
    case "guide:check":
      return card(
        "📋 <b>До публикации</b>\n\n" +
        "1. Открой последнее объявление автора. Уточни, разрешены ли исходник, платформа, формат и баннер.\n\n" +
        "2. Проверь дату эфира, срок подачи, длительность, обязательный хештег и первую строку описания.\n\n" +
        "3. Сохрани условия и согласование. После публикации запиши ссылку, дату и статистику каждого ролика.\n\n" +
        "4. Подай заявку по ссылке из канала. Не плати за проверку и никому не передавай код входа.",
        [[ads, risk], [back, menu]],
      );
    case "guide:ads":
      return card(
        "📣 <b>Реклама в нарезках</b>\n/brands · Каталог рекламодателей и программ\n\n" +
        "<b>Баннер за показы</b>\nНа CopyBanner проверь доступные задания. Уточни площадку, ограничения по странам, оплату за 1 000 принятых показов, лимит бюджета и дату сверки.\n\n" +
        "<b>Прямое размещение</b>\nСогласуй макет, срок, место в кадре и фиксированную сумму письменно. Проверь права на видео и требования к маркировке.\n\n" +
        "<b>В студии</b>\nМонтаж → Субтитры и баннер → Баннер (PNG / JPG). Проверь, что текст читается. Если правила конкурса требуют скрыть рекламу, оставь клип без баннера.",
        [[action("📚 Рекламодатели · " + advertiserCount, "guide:catalog")], [pitch],
          [link("CopyBanner", "https://copybanner.com/"), link("Правила TikTok", "https://ads.tiktok.com/resources/help/article/about-the-content-disclosure-setting-for-creators")],
          [bets, risk], [calc, check], [back, menu]],
      );
    case "guide:bets":
      return card(
        "🔞 <b>Ставки и игры · как устроена оплата</b>\nСправочник для взрослых — под описанием.\n\n" +
        "<b>CPA</b> — фиксированная сумма за подтверждённое действие. Регистрация или депозит сами по себе могут не засчитываться.\n\n" +
        "<b>RevShare</b> — доля от чистого дохода оператора (NGR) по договору. Уточни вычеты и перенос убытка на следующий месяц.\n\n" +
        "<b>Гибрид</b> сочетает обе модели. Холд — срок проверки до подтверждения суммы. Запроси срок, минимум вывода, валюту, комиссии и причины отказа.\n\n" +
        "В РФ для такой рекламы в интернете есть отдельные ограничения. Обычная нарезка в TikTok не входит в перечень разрешённых спортивных площадок. Пометка 18+ сама по себе разрешения не даёт.",
        [[adults], [legal, policy], [terms], [calc, risk], [ads, back], [menu]],
      );
    case "guide:calc":
      return card(
        "🧮 <b>Как проверить начисление</b>\nУсловные числа для сверки отчёта.\n\n" +
        "<b>CPM</b> · 80 000 принятых показов × 50 ₽ / 1 000 = 4 000 ₽. Смотри, сколько показов прошло проверку.\n\n" +
        "<b>CPA</b> · из 10 действий подтвердили 6. При ставке 500 ₽ начислят 6 × 500 = 3 000 ₽ до комиссий.\n\n" +
        "<b>RevShare</b> · если NGR после вычетов составил 8 000 ₽, доля 20% равна 1 600 ₽. Если договор переносит минус, сначала учти его.\n\n" +
        "Проверь порог вывода и дату закрытия периода. При расхождении запроси разбивку отклонений по причинам.",
        [[terms], [bets, ads], [risk], [back, menu]],
      );
    case "guide:risk":
      return card(
        "⚠️ <b>«Чёрная» реклама · когда отказаться</b>\n\n" +
        "Откажись, если предлагают скрывать рекламу, обходить модерацию, использовать чужой аккаунт или показывать ставки несовершеннолетним.\n\n" +
        "Не отправляй деньги за «разблокировку выплаты», коды из SMS, данные карты или доступ к каналу.\n\n" +
        "<b>Если оплату задержали</b>\nСохрани условия, переписку и отчёт. Запроси дату выплаты, число подтверждённых действий и причины отклонений через официальный контакт. До ответа останови размещения.\n\n" +
        "Уточни правила площадки и страны показа. Если подтвердить разрешение нельзя, откажись от заказа.",
        [[legal, policy], [bets, ads], [back, menu]],
      );
    default: return index(channel);
  }
}
