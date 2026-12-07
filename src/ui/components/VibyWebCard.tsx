import { useEffect, useState } from "react";
import { isLocalConfigured, vibyPlanner } from "../../shared/local.js";
import { brainKind, canOrchestrate } from "../../shared/orchestrator.js";
import { isWebKeyService, vibyWeb, WEB_SEARCH_PROVIDERS, webKeyFor } from "../../shared/web.js";
import type { OrchestratorSettings, VibyWebSearch, VibyWebSettings } from "../../shared/api.js";
import { call, useEngines, useSettings } from "../api.js";
import { useT } from "../i18n/index.js";
import { useAction } from "../state.js";
import { Button, Field, Input, Notice, Select, Toggle } from "./ui.js";

/**
 * Settings → Viby → Web access: whether Viby may search the web and read public pages,
 * and what it searches with. By default its own planner's built-in web search (no key); a search
 * service of the person's own (Brave, Tavily, SearXNG) otherwise. A key typed here is that
 * service's alone (picking another service never sends it there), is sealed in the system keyring
 * when there is one, and never comes back to this window.
 */
export function VibyWebCard() {
  const t = useT();
  const settings = useSettings().data;
  const engines = useEngines().data ?? [];
  const [save] = useAction(async (orchestrator: OrchestratorSettings) => call("settings.save", { orchestrator }), t("settings.saveFailed"));
  const current = settings?.orchestrator;
  const web = vibyWeb(current);
  const [url, setUrl] = useState(web.url);
  const [key, setKey] = useState("");
  useEffect(() => setUrl(web.url), [web.url]);
  if (!settings || !current) return null;
  const local = settings.local;
  const planners = engines.filter((engine) => canOrchestrate(engine));
  const plannerId = vibyPlanner({ local, localReady: Boolean(local.enabled && isLocalConfigured(local)), picked: current.engine, engines: planners }) || current.engine;
  const planner = planners.find((engine) => engine.id === plannerId);
  const kind = planner ? brainKind(planner) : null;
  const plannerSearches = kind === "claude" || kind === "grok" || kind === "codex";
  const offline = settings.security.strictOffline;
  const keyService = isWebKeyService(web.search) ? web.search : null;
  const keySaved = Boolean(webKeyFor(web));
  const update = (patch: Partial<VibyWebSettings>) => void save({ ...current, web: { ...web, ...patch } });
  // The key of the service that is picked; the other service's stays as it is.
  const setServiceKey = (value: string) => keyService && update({ keys: { ...web.keys, [keyService]: value } });
  const saveKey = () => {
    const typed = key.trim();
    if (!typed) return;
    setKey("");
    setServiceKey(typed);
  };
  return (
    <div className="card vstack" style={{ gap: 14 }}>
      <Field label={t("orch.web.title")} hint={t("orch.web.hint")}>
        <Toggle checked={web.on} onChange={(on) => update({ on })} label={t("orch.web.label")} />
      </Field>
      {offline && <Notice tone="warn">{t("orch.web.offline")}</Notice>}
      {current.mode === "never" && !offline && <Notice tone="warn">{t("orch.web.neverAsk")}</Notice>}
      <div className="form-grid" style={{ opacity: web.on ? 1 : 0.5 }}>
        <Field label={t("orch.web.search")} hint={t("orch.web.searchHint")}>
          <Select
            value={web.search}
            disabled={!web.on}
            onChange={(event) => {
              // A key typed for one service and not saved yet doesn't follow to the next.
              setKey("");
              update({ search: event.target.value as VibyWebSearch });
            }}
          >
            {WEB_SEARCH_PROVIDERS.map((provider) => (
              <option key={provider} value={provider}>
                {t(`orch.web.search.${provider}` as const)}
              </option>
            ))}
          </Select>
        </Field>
        {web.search === "searxng" && (
          <Field label={t("orch.web.url")} hint={t("orch.web.urlHint")}>
            <Input
              className="mono"
              value={url}
              disabled={!web.on}
              placeholder="http://localhost:8888"
              onChange={(event) => setUrl(event.target.value)}
              onBlur={() => url.trim() !== web.url && update({ url: url.trim() })}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter") (event.target as HTMLInputElement).blur();
              }}
            />
          </Field>
        )}
        {keyService && (
          <Field label={t("orch.web.key")} hint={t("orch.web.keyHint")}>
            <div className="hstack" style={{ gap: 8 }}>
              <Input
                className="mono grow"
                type="password"
                autoComplete="off"
                value={key}
                disabled={!web.on}
                placeholder={keySaved ? t("orch.web.keySaved") : ""}
                onChange={(event) => setKey(event.target.value)}
                onBlur={saveKey}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter") (event.target as HTMLInputElement).blur();
                }}
              />
              {keySaved && (
                <Button size="sm" variant="ghost" onClick={() => setServiceKey("")}>
                  {t("orch.web.keyClear")}
                </Button>
              )}
            </div>
          </Field>
        )}
      </div>
      {web.on && web.search === "planner" && !plannerSearches && <Notice>{t("orch.web.noSearch", { planner: planner?.label ?? plannerId ?? "" })}</Notice>}
    </div>
  );
}
