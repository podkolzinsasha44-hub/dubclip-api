import { useState } from "react";
import { ArrowRight, Check, Clapperboard, CalendarDays, Layers, Search, Crown } from "lucide-react";
import { getWeeklyStats, type ProjectHistoryItem, type UserTemplate } from "../lib/studioStorage";
type Props = {
  history: ProjectHistoryItem[];
  templates: UserTemplate[];
  credits: number;
  free: number;
  queued: number;
  busy: boolean;
  go: (target: "studio" | "farm" | "pricing" | "scenes") => void;
  apply: (t: UserTemplate) => void;
  publish: (id: string) => void;
  account?: number | null;
};
export function Cabinet({
  history,
  templates,
  credits,
  free,
  queued,
  busy,
  go,
  apply,
  publish,
  account,
}: Props) {
  const [status, filter] = useState("all");
  const [query, search] = useState("");
  const stats = getWeeklyStats(history, templates.length);
  const list = history.filter(
    (item) =>
      (status === "all" || (status === "posted") === !!item.published) &&
      item.title.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <section className="cf-cabinet">
      <div className="rd-head">
        <div>
          <div className="rd-kicker">{account ? "TELEGRAM · " + account : "ГОСТЕВОЙ РЕЖИМ"}</div>
          <h2>Мой кабинет</h2>
          <p>
            Бесплатных клипов сегодня осталось {free}. На балансе PRO — {credits}.
          </p>
        </div>
        <button onClick={() => go("studio")}>
          В студию <ArrowRight size={17} />
        </button>
      </div>
      <div className="cab-kpi">
        <div>
          <Clapperboard />
          За неделю<strong>{stats.created7d}</strong>
          <span>Опубликовано {stats.published7d}</span>
        </div>
        <button onClick={() => go("farm")}>
          <CalendarDays />В очереди<strong>{queued}</strong>
          <span>План публикаций ↗</span>
        </button>
        <button onClick={() => go("scenes")}>
          <Layers />
          Шаблоны<strong>{templates.length}</strong>
          <span>Выбрать залипалку ↗</span>
        </button>
        <button onClick={() => go("pricing")}>
          <Crown />
          Баланс PRO<strong>{credits}</strong>
          <span>Тарифы и профиль ↗</span>
        </button>
      </div>
      {templates.length > 0 && (
        <div className="cab-projects">
          <h3>Мои стили</h3>
          <div className="cab-filters">
            {templates.map((t) => (
              <button key={t.id} disabled={busy} onClick={() => apply(t)}>
                {t.name} <ArrowRight size={14} />
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="cab-projects">
        <h3>Мои клипы</h3>
        <p>История последних 30 экспортов в этом браузере. Видеофайлы хранятся там, куда ты их скачал.</p>
        {history.length > 0 ? (
          <>
            <div className="cab-filters">
              <label>
                <Search size={16} />
                <input
                  type="search"
                  aria-label="Найти клип"
                  placeholder="Поиск по названию"
                  value={query}
                  onChange={(e) => search(e.target.value)}
                />
              </label>
              {[
                ["all", "Все"],
                ["ready", "Готовые"],
                ["posted", "Опубликованные"],
              ].map(([id, label]) => (
                <button key={id} aria-pressed={status === id} onClick={() => filter(id)}>
                  {label}
                </button>
              ))}
            </div>
            {list.map((item) => (
              <div className="cab-item" key={item.id}>
                <div>
                  <strong>{item.title}</strong>
                  <p>
                    {new Date(item.createdAt).toLocaleDateString("ru-RU")} · {item.mode.toUpperCase()} ·{" "}
                    {item.sourceType === "twitch" ? "Twitch" : "Файл"}
                  </p>
                </div>
                <button aria-pressed={!!item.published} onClick={() => publish(item.id)}>
                  {item.published ? (
                    <>
                      <Check size={15} /> Опубликован
                    </>
                  ) : (
                    "Отметить публикацию"
                  )}
                </button>
              </div>
            ))}
            {!list.length && <p>По этим условиям клипов нет.</p>}
          </>
        ) : (
          <button className="cab-start" onClick={() => go("studio")}>
            Создать первый клип <ArrowRight size={16} />
          </button>
        )}
      </div>
    </section>
  );
}
