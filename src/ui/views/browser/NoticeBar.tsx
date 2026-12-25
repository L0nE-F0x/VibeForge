import { AppWindow, KeyRound, TriangleAlert } from "lucide-react";
import { useState } from "react";
import type { BrowserTab } from "../../../shared/api.js";
import { urlHost } from "../../../shared/browser.js";
import { call } from "../../api.js";
import { Button, Input } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import type { Act } from "./shared.js";

/** What a page asks for, in a strip above it: the page stays in view, and nothing happens until it is answered. */
export function NoticeBar({ tab, act }: { tab: BrowserTab; act: Act }) {
  const t = useT();
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const notice = tab.notice;
  if (!notice) return null;
  const answer = (yes: boolean) => act(call("browser.command", yes ? "notice-allow" : "notice-dismiss", tab.id));
  const site = urlHost(notice.url);
  if (notice.kind === "sign-in") {
    return (
      <form
        className="browser-notice"
        data-testid="browser-notice"
        aria-label={t("browser.notice.signIn", { site })}
        onSubmit={(event) => {
          event.preventDefault();
          act(call("browser.signIn", tab.id, name, password));
          setPassword("");
        }}
      >
        <KeyRound size={14} aria-hidden />
        <span className="browser-notice-text">{notice.again ? t("browser.notice.signInAgain", { site }) : t("browser.notice.signIn", { site })}</span>
        <Input autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder={t("browser.notice.username")} aria-label={t("browser.notice.username")} autoComplete="off" />
        <Input type="password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder={t("browser.notice.password")} aria-label={t("browser.notice.password")} autoComplete="off" />
        <Button size="sm" type="submit">
          {t("browser.notice.signInButton")}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => answer(false)}>
          {t("common.cancel")}
        </Button>
      </form>
    );
  }
  const [text, yes] =
    notice.kind === "popup"
      ? [t("browser.notice.popup", { site }), t("common.open")]
      : notice.kind === "external"
        ? [t("browser.notice.external", { app: notice.url.split(":")[0] }), t("common.open")]
        : [t("browser.notice.unsaved"), t("browser.notice.leave")];
  const Icon = notice.kind === "unsaved" ? TriangleAlert : AppWindow;
  return (
    <div className="browser-notice" role="alert" data-testid="browser-notice">
      <Icon size={14} aria-hidden />
      <span className="browser-notice-text">{text}</span>
      <Button size="sm" onClick={() => answer(true)}>
        {yes}
      </Button>
      <Button size="sm" variant="ghost" onClick={() => answer(false)}>
        {notice.kind === "unsaved" ? t("browser.notice.stay") : t("common.dismiss")}
      </Button>
    </div>
  );
}
