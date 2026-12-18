import { lazy, Suspense, useState, useRef, useEffect } from "react";
import {
  ArrowUpRight,
  ArrowRight,
  Play,
  Pause,
  Send,
  Plus,
  Menu,
  X,
  Clock3,
  TvMinimalPlay,
  FileVideo,
  Scissors,
  AudioLines,
  Captions,
  Check,
  Star,
  ChevronRight,
} from "lucide-react";
import { VoxelLogo } from "./VoxelLogo";
import type { SceneChoice } from "./Scenes";
import "./front.css";
const Scenes = lazy(() => import("./Scenes"));
export type OpenStudio = (
  mode: "cabinet" | "radar" | "clips" | "prices" | "local",
  scene?: SceneChoice,
) => void;

const points = [
  {
    at: 18,
    label: "Смех",
    text: "Резкий скачок громкости. Захвати начало шутки за несколько секунд до смеха.",
    color: "#bb99ff",
  },
  {
    at: 51,
    label: "Взрыв чата",
    text: "Зрители одновременно пишут «клипайте». Радар отступает назад, чтобы в клип попала и завязка.",
    color: "#65ffb0",
  },
  {
    at: 84,
    label: "Движение",
    text: "В кадре началось действие. Сверь начало сцены со звуком и подвинь границы клипа.",
    color: "#ffab74",
  },
];
const bars = Array.from({ length: 235 }, (_, i) => {
  const x = (100 * i) / 234;
  const j = points.findIndex((p) => Math.abs(p.at - x) < 7);
  const peak = j === -1 ? 0 : Math.cos((points[j].at - x) * 0.22) ** 2;
  return (
    <i
      key={i}
      style={{
        height:
          6 +
          Math.sin(i * 9.41 + 4) ** 2 * 13 +
          Math.cos(i * 0.33) ** 6 * 14 +
          peak * (34 + Math.sin(i * 2.7) ** 2 * 40) +
          "%",
        background: j < 0 ? undefined : points[j].color,
      }}
    />
  );
});
const time = (x: number) => new Date(Math.round(x * 54) * 1000).toISOString().slice(11, 19);
function Demo({ open, playing, toggle }: { open: OpenStudio; playing: boolean; toggle: () => void }) {
  const [position, setPosition] = useState(51);
  const seek = setPosition;
  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      if (!document.hidden) setPosition((x) => (x >= 100 ? 0 : x + 0.25));
    }, 50);
    return () => clearInterval(id);
  }, [playing]);
  const current = position < 34.5 ? 0 : position < 67.5 ? 1 : 2;
  return (
    <section className="cf-scope" id="demo">
      <div className="cf-toolrow">
        <h2>
          <AudioLines />
          Радар моментов
        </h2>
        <small>Демо</small>
        <span>
          <Clock3 size={15} /> 01:30:00
        </span>
      </div>
      <div className="cf-wave">
        <button
          className="cf-round"
          aria-label={playing ? "Остановить демо" : "Запустить демо"}
          onClick={toggle}
        >
          {playing ? <Pause size={18} /> : <Play size={18} fill="currentColor" />}
        </button>
        <div className="cf-audio">
          {bars}
          <b style={{ left: position + "%" }}>
            <em>{time(position)}</em>
          </b>
          <input
            type="range"
            min="0"
            max="100"
            step=".1"
            value={position}
            aria-label="Позиция в примере"
            aria-valuetext={time(position)}
            onChange={(e) => seek(+e.target.value)}
          />
        </div>
      </div>
      <div className="cf-peaks">
        {points.map((p, i) => (
          <button
            key={p.at}
            aria-pressed={i === current}
            onClick={() => {
              if (playing) toggle();
              seek(p.at);
            }}
          >
            <span style={{ color: p.color }}>●</span> {p.label} <time>{time(p.at)}</time>
          </button>
        ))}
      </div>
      <div className="cf-explain">
        <p>{points[current].text}</p>
        <button onClick={() => open("radar")}>
          Разобрать стрим <ArrowRight size={16} />
        </button>
      </div>
    </section>
  );
}
const faq = [
  [
    "Как найти стрим?",
    "Введи ник, ссылку на канал Twitch или адрес записи. Для канала выбери эфир из архива, затем запусти разбор чата. Если запись или чат недоступны, открой свой видеофайл.",
  ],
  [
    "Что можно сделать без чата?",
    "В режиме локальной записи Радар анализирует звук и движение в кадре. По желанию добавь файл чата TXT или JSON с таймкодами.",
  ],
  [
    "Куда попадает моё видео?",
    "Монтаж и распознавание речи идут в браузере. Локальный исходник остаётся на устройстве. Сервер получает готовый клип, если отправить его в Telegram или создать временную ссылку.",
  ],
  [
    "Сработает на телефоне?",
    "Открой студию в браузере или в Telegram и включи лёгкий режим. Для длинной записи лучше использовать компьютер. Во время сборки оставь вкладку открытой.",
  ],
  [
    "Как опубликовать результат?",
    "Скачай вертикальный MP4 размером 720 × 1280 и загрузи его на выбранную площадку вручную. В кабинете можно составить план публикаций. Используй записи, на которые у тебя есть права.",
  ],
];
const nav = [
  ["how", "Как работает"],
  ["scenes", "Залипалки"],
  ["plans", "Тарифы"],
  ["faq", "Вопросы"],
];
const bot = "https://t.me/clipfarm_app_bot";
function Brand() {
  return (
    <a className="cf-brand" href="#top">
      <VoxelLogo size={36} />
      ClipFarm
    </a>
  );
}
export default function FrontPage({ open }: { open: OpenStudio }) {
  const [menu, setMenu] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [loadGallery, setLoadGallery] = useState(false);
  const gallery = useRef<HTMLElement>(null);
  useEffect(() => {
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setLoadGallery(true);
          io.disconnect();
        }
      },
      { rootMargin: "450px" },
    );
    if (gallery.current) io.observe(gallery.current);
    const watch = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) setPlaying(false);
    });
    watch.observe(document.getElementById("demo")!);
    return () => {
      io.disconnect();
      watch.disconnect();
    };
  }, []);
  const demo = () => {
    setPlaying(true);
    document
      .getElementById("demo")
      ?.scrollIntoView({
        block: "center",
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
  };
  return (
    <div id="top" className="cf-front">
      <header>
        <div className="cf-wrap cf-bar">
          <Brand />
          <nav className={menu ? "shown" : ""}>
            {nav.map(([key, name]) => (
              <a href={"#" + key} key={key} onClick={() => setMenu(false)}>
                {name}
              </a>
            ))}
          </nav>
          <div className="cf-links">
            <a href={bot} target="_blank" rel="noreferrer" aria-label="Telegram">
              <Send size={18} />
            </a>
            <button className="cf-alt" onClick={() => open("cabinet")}>
              Кабинет <ArrowUpRight size={18} />
            </button>
            <button className="cf-menu" aria-label="Меню" aria-expanded={menu} onClick={() => setMenu(!menu)}>
              {menu ? <X /> : <Menu />}
            </button>
          </div>
        </div>
      </header>
      <main>
        <div className="cf-hero">
          <div className="cf-land">
            <img
              fetchPriority="high"
              src="./twilight.webp"
              width="1942"
              height="809"
              alt="Пиксельный монитор с ростком и кот на ночном холме"
            />
            {[
              [52, 22],
              [59, 18],
              [76, 20],
              [85, 32],
              [56, 65],
              [92, 57],
              [49, 75],
              [81, 75],
              [96, 41],
              [62, 84],
            ].map(([x, y], i) => (
              <i key={i} style={{ left: x + "%", top: y + "%", animationDelay: -i * 0.71 + "s" }} />
            ))}
            <button aria-label="Включить демонстрацию Радара" onClick={demo} />
          </div>
          <div className="cf-wrap cf-copy">
            <div className="cf-tag">
              <i /> НАРЕЗКА СТРИМОВ С ИИ
            </div>
            <h1>
              Из стрима
              <br />
              <em>
                в клипы<span>.</span>
              </em>
            </h1>
            <p>
              Находи яркие моменты по реакциям чата и звуку. Добавляй субтитры и залипалки прямо в браузере.
            </p>
            <div className="cf-actions">
              <button className="cf-green" onClick={() => open("radar")}>
                Создать клип <ArrowRight size={20} />
              </button>
              <button className="cf-alt" onClick={demo}>
                <Play size={16} fill="currentColor" />
                Смотреть демо
              </button>
            </div>
            <div className="cf-note">
              <Check size={16} />3 клипа в день бесплатно <b /> Без карты
            </div>
          </div>
        </div>
        <div className="cf-wrap">
          <Demo open={open} playing={playing} toggle={() => setPlaying((v) => !v)} />
          <section id="how" className="cf-section">
            <h2>Как это работает</h2>
            <div className="cf-steps">
              {(
                [
                  [
                    TvMinimalPlay,
                    "Выбери запись",
                    "Найди канал Twitch или вставь ссылку на эфир. Есть видео на устройстве? Открой его в Радаре.",
                    "Найти стрим",
                    "radar",
                  ],
                  [
                    Scissors,
                    "Поймай момент",
                    "Посмотри, где чат оживился. Уточни границы по фразам или выбери готовый клип Twitch.",
                    "Клипы Twitch",
                    "clips",
                  ],
                  [
                    Captions,
                    "Собери клип",
                    "Поставь вебку, оформи русские субтитры и сохрани вертикальное видео в MP4.",
                    "Открыть файл",
                    "local",
                  ],
                ] as const
              ).map(([Icon, title, desc, action, mode], i) => (
                <article key={title}>
                  <div>
                    <Icon />
                    <small>0{i + 1}</small>
                  </div>
                  <h3>{title}</h3>
                  <p>{desc}</p>
                  <button onClick={() => open(mode)}>
                    {mode === "local" && <FileVideo size={16} />}
                    {action}
                    <ArrowUpRight size={16} />
                  </button>
                </article>
              ))}
            </div>
          </section>
          <section id="scenes" ref={gallery} className="cf-section">
            <h2>Залипалки</h2>
            <p>Выбери анимацию для нижней части кадра. Цвет и скорость можно изменить в студии.</p>
            {loadGallery && (
              <Suspense fallback={<p>Загружаем сцены…</p>}>
                <Scenes apply={(scene) => open("radar", scene)} />
              </Suspense>
            )}
          </section>
          <section id="plans" className="cf-section">
            <h2>Тарифы</h2>
            <div className="cf-plans">
              <article>
                <div className="cf-tag">FREE</div>
                <h3>3 клипа в день</h3>
                <p>Анализ записей, залипалки и субтитры. На готовом ролике останется подпись ClipFarm.</p>
                <button className="cf-alt" onClick={() => open("radar")}>
                  Начать бесплатно <ArrowRight size={17} />
                </button>
              </article>
              <article>
                <div className="cf-tag">
                  <Star size={15} /> PRO
                </div>
                <h3>Без подписи ClipFarm</h3>
                <p>
                  За один проект списывается один кредит. В течение 24 часов правки этого проекта бесплатны.
                </p>
                <div className="cf-bundles">
                  {[
                    [15, 150],
                    [60, 350],
                    [200, 900],
                  ].map(([n, s]) => (
                    <button key={n} onClick={() => open("prices")}>
                      {n} клипов <strong>{s} ★</strong>
                    </button>
                  ))}
                </div>
                <button onClick={() => open("prices")}>
                  Подробнее о PRO <ChevronRight size={17} />
                </button>
              </article>
            </div>
          </section>
          <section id="faq" className="cf-section">
            <h2>Частые вопросы</h2>
            {faq.map(([q, a]) => (
              <details key={q}>
                <summary>
                  {q}
                  <Plus size={19} />
                </summary>
                <p>{a}</p>
              </details>
            ))}
          </section>
          <footer className="cf-bar">
            <Brand />
            <a href={bot} target="_blank" rel="noreferrer">
              <Send size={17} />
              Telegram
            </a>
          </footer>
        </div>
      </main>
    </div>
  );
}
