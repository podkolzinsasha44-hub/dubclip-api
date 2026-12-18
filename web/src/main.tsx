import { StrictMode, Suspense, lazy, useState } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import FrontPage, { type OpenStudio } from "./components/FrontPage";
import { isTelegramMiniApp } from "./lib/downloadVideo";
const Studio = lazy(() => import("./App"));
function Root() {
  const [entered, setEntered] = useState(
    () =>
      isTelegramMiniApp() ||
      location.hash.includes("tgWebApp") ||
      ["tpl", "tab", "clip", "login", "key", "tgWebAppStartParam", "tgWebAppData"].some((k) =>
        new URLSearchParams(location.search).has(k),
      ),
  );

  const open: OpenStudio = (mode, scene) => {
    const next = new URL(location.href);
    next.hash = "";
    if (mode === "local") next.searchParams.set("source", "local");
    else next.searchParams.delete("source");
    if (scene) {
      next.searchParams.set("scene", scene.preset);
      next.searchParams.set("palette", scene.palette);
      next.searchParams.set("speed", scene.speed);
    }
    next.searchParams.set("tab", mode === "prices" ? "pricing" : mode === "cabinet" ? "cabinet" : "studio");
    if (mode === "clips") next.searchParams.set("login", "buster");
    else next.searchParams.delete("login");

    history.replaceState(null, "", next.href);
    setEntered(true);
    scrollTo(0, 0);
  };
  if (!entered) return <FrontPage open={open} />;
  return (
    <Suspense fallback={<div className="p-12 text-center">Открываем студию…</div>}>
      <Studio
        home={() => {
          history.replaceState(null, "", location.pathname);
          setEntered(false);
          scrollTo(0, 0);
        }}
      />
    </Suspense>
  );
}
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
