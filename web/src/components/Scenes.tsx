import { useState, useRef, useEffect } from "react";
import { ArrowRight, Dices, Pause, Play } from "lucide-react";
import {
  paintScene,
  startZalipalkaPreview,
  type ZalipalkaPreset,
  type ZalipalkaPalette,
  type ZalipalkaSpeed,
} from "../lib/zalipalka";
import { ZALIPALKA_PRESETS, PALETTE_SWATCHES, SPEEDS } from "../lib/scenes";
import "./scenes.css";
export type SceneChoice = { preset: ZalipalkaPreset; palette: ZalipalkaPalette; speed: ZalipalkaSpeed };
const available = ZALIPALKA_PRESETS.filter(
  (s): s is { id: ZalipalkaPreset; label: string } => s.id !== "custom",
);
export function SceneThumb({ id }: { id: ZalipalkaPreset }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current!;
    const io = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      io.disconnect();
      paintScene(el, { preset: id, palette: "rainbow", speed: "normal" });
    });
    io.observe(el);
    return () => io.disconnect();
  }, [id]);
  return <canvas aria-hidden="true" ref={ref} className="scene-thumb" width="216" height="186" />;
}
export default function Scenes({
  apply,
  initial,
  disabled = false,
}: {
  apply: (choice: SceneChoice) => void;
  initial?: SceneChoice;
  disabled?: boolean;
}) {
  const [preset, pick] = useState<ZalipalkaPreset>(initial?.preset || "prism");
  const [palette, tint] = useState<ZalipalkaPalette>(initial?.palette || "rainbow");
  const [speed, pace] = useState<ZalipalkaSpeed>(initial?.speed || "normal");
  const [paused, pause] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current!;
    const options = { preset, palette, speed };
    let stop: (() => void) | undefined;
    let visible = false;
    const refresh = () => {
      stop?.();
      if (document.hidden || !visible) return;
      if (paused || disabled) paintScene(el, options);
      else stop = startZalipalkaPreview(el, options);
    };
    const io = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      refresh();
    });
    io.observe(el);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      io.disconnect();
      stop?.();
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [preset, palette, speed, paused, disabled]);
  function shuffle() {
    const rest = available.filter((x) => x.id !== preset);
    pick(rest[Math.floor(Math.random() * rest.length)].id);
    tint(PALETTE_SWATCHES[Math.floor(Math.random() * PALETTE_SWATCHES.length)].id);
    pace(SPEEDS[Math.floor(Math.random() * SPEEDS.length)].id);
  }
  return (
    <div className="scenes">
      <div className="scene-view">
        <div>
          <strong>{available.find((s) => s.id === preset)?.label}</strong>
          <button
            onClick={() => pause(!paused)}
            aria-label={paused ? "Запустить анимацию" : "Пауза анимации"}
          >
            {paused ? <Play size={17} /> : <Pause size={17} />}
          </button>
        </div>
        <canvas ref={ref} width="432" height="372" aria-label="Пример залипалки" />
        <button className="cf-green" disabled={disabled} onClick={() => apply({ preset, palette, speed })}>
          Применить в студии <ArrowRight size={17} />
        </button>
      </div>
      <div className="scene-options">
        <div>
          <strong>{available.length} сцен</strong>
          <button onClick={shuffle}>
            <Dices size={16} /> Случайная
          </button>
        </div>
        <div className="scene-grid">
          {available.map((s) => (
            <button key={s.id} aria-pressed={preset === s.id} onClick={() => pick(s.id)}>
              <SceneThumb id={s.id} />
              {s.label}
            </button>
          ))}
        </div>
        <div className="scene-row">
          <span>Цвет</span>
          {PALETTE_SWATCHES.map((p) => (
            <button
              style={{ background: p.bg }}
              key={p.id}
              title={p.label}
              aria-label={p.label}
              aria-pressed={p.id === palette}
              onClick={() => tint(p.id)}
            />
          ))}
        </div>
        <div className="scene-row">
          <span>Темп</span>
          {SPEEDS.map((p) => (
            <button key={p.id} aria-pressed={p.id === speed} onClick={() => pace(p.id)}>
              {p.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
