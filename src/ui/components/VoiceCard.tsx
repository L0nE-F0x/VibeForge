import { Copy, Download, FolderOpen, Keyboard, Mic, Square, Volume2 } from "lucide-react";
import { useRef, useState } from "react";
import type { DownloadKind, VoiceSettings, VoiceStatus } from "../../shared/api.js";
import { tildify } from "../../shared/text.js";
import { isEnglishOnly, MAX_SECONDS, modelBackend, type ModelChoice } from "../../shared/voice-catalog.js";
import { call, useAgents, useAppInfo, useSettings } from "../api.js";
import { coreText } from "../core-text.js";
import { LANGUAGES, useT, type Key } from "../i18n/index.js";
import { Rich } from "../i18n/Rich.js";
import { useAction, useToast } from "../state.js";
import { MicButton, useDictateKeys, useDictationTarget, useVoiceStatus } from "../voice.js";
import { VoiceKeys } from "./VoiceKeys.js";
import { Button, Chip, Field, Notice, Select, Toggle, type FieldControl } from "./ui.js";

// Settings → Voice: speech-to-text, dictate keys and buttons, Viby's voice, and the desktop
// keybinding that reaches VibeForge from anywhere.

function basename(file: string): string {
  return file.slice(file.lastIndexOf("/") + 1);
}

function StatusRow({ ok, label, detail, children }: { ok: boolean; label: string; detail: string; children?: React.ReactNode }) {
  return (
    <div className="hstack" style={{ gap: 10 }}>
      <span className={`dot ${ok ? "exited" : "failed"}`} />
      <span className="vstack grow" style={{ gap: 1, minWidth: 0 }}>
        <strong>{label}</strong>
        <span className="faint mono truncate" style={{ fontSize: "var(--fs-xs)" }}>
          {detail}
        </span>
      </span>
      {children}
    </div>
  );
}

/** One catalog as a list to pick from and a Download button, with the progress of whatever is downloading. */
function Downloads({ status, kind, items, hint, id }: { status: VoiceStatus; kind: DownloadKind; items: Array<{ id: string; mb: number; path: string | null; tip: string }>; hint: string; id?: string }) {
  const t = useT();
  const [start] = useAction(async (id: string) => call("voice.download", kind, id), t("voice.downloadFailed"));
  const download = status.download;
  const mine = download?.kind === kind ? download : null;
  const [picked, setPicked] = useState<string>(() => (items.find((item) => !item.path) ?? items[0])?.id ?? "");
  const choice = items.find((item) => item.id === picked);
  return (
    <div className="vstack" style={{ gap: 8 }}>
      <div className="hstack" style={{ gap: 6, maxWidth: 560 }}>
        <Select id={id} value={picked} onChange={(event) => setPicked(event.target.value)} disabled={Boolean(download)}>
          {items.map((item) => (
            <option key={item.id} value={item.id}>
              {item.id} · {item.mb} MB · {item.tip}
              {item.path ? " ✓" : ""}
            </option>
          ))}
        </Select>
        <Button icon={Download} disabled={!choice || Boolean(choice.path) || Boolean(download)} busy={Boolean(mine)} onClick={() => choice && void start(choice.id)}>
          {t("voice.download")}
        </Button>
      </div>
      {mine && (
        <div className="hstack" style={{ gap: 10 }}>
          <div className="voice-progress grow">
            <i style={{ width: `${Math.min(100, (mine.received / Math.max(1, mine.total)) * 100).toFixed(1)}%` }} />
          </div>
          <span className="mono faint" style={{ fontSize: "var(--fs-xs)" }}>
            {Math.round(mine.received / 1_000_000)} / {Math.round(mine.total / 1_000_000)} MB
          </span>
          <Button size="sm" variant="ghost" icon={Square} onClick={() => void call("voice.stopDownload")}>
            {t("common.cancel")}
          </Button>
        </div>
      )}
      {status.downloadError && !download && (
        <Notice tone="bad">
          {t("voice.downloadFailed")}: {coreText(status.downloadError)}
        </Notice>
      )}
      <span className="faint" style={{ fontSize: "var(--fs-sm)" }}>
        {hint}
      </span>
    </div>
  );
}
// A Field labels its list like a plain Select.
(Downloads as FieldControl).fieldName = "id";

/** Dictate into a scratch line, to see how well the model does before trusting it with a prompt. */
function TryIt() {
  const t = useT();
  const [heard, setHeard] = useState("");
  const line = useRef<HTMLDivElement>(null);
  const target = useDictationTarget(() => ({
    label: t("voice.tryLabel"),
    element: () => line.current,
    insert: (text) => setHeard(text),
  }));
  return (
    <div ref={line} className="hstack voice-try" onFocusCapture={target.onFocusCapture}>
      <MicButton target={target.target} />
      <span className={`grow selectable ${heard ? "" : "faint"}`}>{heard || t("voice.tryEmpty")}</span>
    </div>
  );
}

function modelCatalogTip(choice: ModelChoice, t: (key: Key) => string): string {
  if (choice.note === "parakeet") return t("voice.modelTip.parakeet");
  if (choice.note === "parakeetEn") return t("voice.modelTip.parakeetEn");
  if (choice.note === "canary") return t("voice.modelTip.canary");
  if (choice.note === "moonshine") return t("voice.modelTip.moonshine");
  if (choice.note === "distil") return t("voice.modelTip.distil");
  if (choice.note === "whisperQuant") return choice.englishOnly ? t("voice.modelTip.whisperQuantEn") : t("voice.modelTip.whisperQuant");
  return choice.englishOnly ? t("voice.englishOnly") : t("voice.multilingual");
}

export function VoiceCard() {
  const t = useT();
  const { push } = useToast();
  const settings = useSettings().data;
  const agents = useAgents().data ?? [];
  const status = useVoiceStatus().data;
  const home = useAppInfo().data?.home ?? "";
  const dictateKeys = useDictateKeys();
  const [patch] = useAction(async (next: Partial<VoiceSettings>) => {
    if (settings) await call("settings.save", { voice: { ...settings.voice, ...next } });
  }, t("voice.saveFailed"));
  const [downloadSherpa] = useAction(async () => call("voice.download", "sherpa", "runtime"), t("voice.downloadFailed"));
  const [install, installing] = useAction(async () => {
    const file = await call("voice.installBindings");
    push("success", t("voice.bindingsAdded"), tildify(file, home));
  }, t("voice.bindingsFailed"));
  if (!settings || !status) return null;
  const voice = settings.voice;
  const whisper = status.server ?? status.cli;
  const sherpa = status.sherpa ?? null;
  const activeBackend = status.model ? modelBackend(status.model) : null;
  const hasSherpaModel = status.models.some((file) => modelBackend(file) === "sherpa");
  const englishOnly = status.model ? isEnglishOnly(status.model) : false;
  const canSpeak = Boolean(status.piper && status.player && status.speaker);

  return (
    <div className="vstack" style={{ gap: 14 }}>
      <div className="card vstack" style={{ gap: 14 }}>
        <Notice icon={Mic}>{t("voice.privacy")}</Notice>
        <Notice>{t("proactive.voiceCrossLink")}</Notice>
        <div className="vstack" style={{ gap: 10 }}>
          <StatusRow ok={Boolean(status.recorder)} label={t("voice.recorder")} detail={status.recorder ?? t("voice.recorderMissing")} />
          {(Boolean(whisper) || activeBackend !== "sherpa") && (
            <StatusRow ok={Boolean(whisper)} label="whisper.cpp" detail={whisper ? `${tildify(whisper, home)}${status.server ? "" : ` · ${t("voice.cliOnly")}`}` : t("voice.whisperMissing")}>
              {!whisper && <code className="selectable mono">sudo pacman -S whisper-cpp</code>}
            </StatusRow>
          )}
          {(Boolean(sherpa) || hasSherpaModel || !whisper) && (
            <StatusRow ok={Boolean(sherpa) || !hasSherpaModel} label="sherpa-onnx" detail={sherpa ? tildify(sherpa, home) : hasSherpaModel ? t("voice.whisperMissing") : t("voice.sherpaAuto")}>
              {!sherpa && hasSherpaModel && (
                <Button size="sm" icon={Download} busy={status.download?.kind === "sherpa"} disabled={Boolean(status.download)} onClick={() => void downloadSherpa()}>
                  {t("voice.download")}
                </Button>
              )}
            </StatusRow>
          )}
          <StatusRow ok={Boolean(status.model)} label={t("voice.model")} detail={status.model ? tildify(status.model, home) : t("voice.modelMissing")}>
            {status.model && <Button size="sm" variant="ghost" icon={FolderOpen} tip={t("common.openFileManager")} onClick={() => void call("app.openPath", status.model!.replace(/\/[^/]+$/, ""))} />}
          </StatusRow>
        </div>

        <div className="form-grid">
          <Field label={t("voice.model")} hint={status.models.length ? t("voice.modelHint") : undefined}>
            <Select value={status.models.includes(voice.model) ? voice.model : ""} onChange={(event) => void patch({ model: event.target.value })} disabled={!status.models.length}>
              <option value="">{status.model && !status.models.includes(voice.model) ? t("voice.modelBest", { name: basename(status.model) }) : t("voice.modelAuto")}</option>
              {status.models.map((file) => (
                <option key={file} value={file}>
                  {basename(file)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("voice.language")} hint={englishOnly ? t("voice.englishOnlyHint") : t("voice.languageHint")}>
            <Select value={voice.language} disabled={englishOnly} onChange={(event) => void patch({ language: event.target.value })}>
              <option value="auto">{t("voice.languageAuto")}</option>
              {LANGUAGES.map((language) => (
                <option key={language.code} value={language.code}>
                  {language.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <Field label={t("voice.getModel")}>
          <Downloads
            status={status}
            kind="model"
            items={status.catalog.map((choice) => ({ ...choice, tip: modelCatalogTip(choice, t) }))}
            hint={t("voice.downloadHint", { dir: tildify(status.modelDir, home) })}
          />
        </Field>

        <Field label={t("voice.try")} hint={<Rich text={t("voice.tryHint", { keys: dictateKeys, minutes: MAX_SECONDS / 60 })} />}>
          {status.ready ? <TryIt /> : <Chip tone="warn">{t("voice.notReady")}</Chip>}
        </Field>
      </div>

      <VoiceKeys voice={voice} patch={(next) => void patch(next)} />

      <div className="section-title">
        <Volume2 size={13} /> {t("voice.talkTitle")}
      </div>
      <div className="card vstack" style={{ gap: 14 }}>
        <span className="faint">{t("voice.talkIntro")}</span>
        <div className="vstack" style={{ gap: 10 }}>
          <StatusRow ok={Boolean(status.piper)} label="Piper" detail={status.piper ? tildify(status.piper, home) : t("voice.piperMissing")}>
            {!status.piper && <code className="selectable mono">uv tool install piper-tts</code>}
          </StatusRow>
          <StatusRow ok={Boolean(status.player)} label={t("voice.player")} detail={status.player ?? t("voice.playerMissing")} />
          <StatusRow ok={Boolean(status.speaker)} label={t("voice.voice")} detail={status.speaker ? tildify(status.speaker, home) : t("voice.voiceMissing")} />
          <StatusRow ok={status.detector} label={t("voice.detector")} detail={status.detector ? t("voice.detectorOn") : t("voice.detectorOff")} />
          <StatusRow ok={status.echoCancel} label={t("voice.echo")} detail={status.echoCancel ? t("voice.echoOn") : t("voice.echoOff")} />
        </div>
        <div className="form-grid">
          <Field hint={t("voice.talkBackHint")}>
            <Toggle checked={voice.talkBack} onChange={(talkBack) => void patch({ talkBack })} label={t("voice.talkBack")} />
          </Field>
          <Field label={t("voice.talkOver")} hint={t("voice.talkOverHint")}>
            <Select value={voice.talkOver} onChange={(event) => void patch({ talkOver: event.target.value as VoiceSettings["talkOver"] })}>
              <option value="auto">{t("voice.talkOver.auto")}</option>
              <option value="always">{t("voice.talkOver.always")}</option>
              <option value="never">{t("voice.talkOver.never")}</option>
            </Select>
          </Field>
          <Field label={t("voice.voice")} hint={t("voice.voiceHint")}>
            <div className="hstack" style={{ gap: 6 }}>
              <Select value={status.voices.includes(voice.speaker) ? voice.speaker : ""} aria-label={t("voice.voice")} onChange={(event) => void patch({ speaker: event.target.value })} disabled={!status.voices.length}>
                <option value="">{status.speaker && !status.voices.includes(voice.speaker) ? t("voice.voiceAutoNamed", { name: basename(status.speaker).replace(/\.onnx$/, "") }) : t("voice.voiceAuto")}</option>
                {status.voices.map((file) => (
                  <option key={file} value={file}>
                    {basename(file).replace(/\.onnx$/, "")}
                  </option>
                ))}
              </Select>
              <Button
                icon={status.speaking ? Square : Volume2}
                disabled={!canSpeak}
                tip={status.speaking ? t("voice.silence") : t("voice.hearIt")}
                onClick={() => void (status.speaking ? call("voice.silence") : call("voice.speak", t("voice.sample")))}
              />
            </div>
          </Field>
        </div>
        <Field label={t("voice.getVoice")}>
          <Downloads
            status={status}
            kind="voice"
            items={status.voiceCatalog.map((choice) => ({ ...choice, tip: LANGUAGES.find((language) => language.code === choice.language)?.name ?? choice.language }))}
            hint={t("voice.voiceDownloadHint", { dir: tildify(status.voiceDir, home) })}
          />
        </Field>
      </div>

      <div className="section-title">
        <Keyboard size={13} /> {t("voice.anywhereTitle")}
      </div>
      <div className="card vstack" style={{ gap: 12 }}>
        <span className="faint">
          <Rich text={t("voice.anywhereIntro")} />
        </span>
        <Field label={t("voice.agent")} hint={t("voice.agentHint")}>
          <Select value={agents.some((agent) => agent.id === voice.agent) ? voice.agent : ""} onChange={(event) => void patch({ agent: event.target.value })}>
            <option value="">{t("voice.agentLast")}</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}
              </option>
            ))}
          </Select>
        </Field>
        <pre className="about-env selectable">{status.hyprland.text}</pre>
        <div className="hstack wrap" style={{ gap: 8 }}>
          <Button variant={status.hyprland.installed ? "default" : "primary"} icon={Keyboard} busy={installing} disabled={status.hyprland.installed} onClick={() => void install()}>
            {status.hyprland.installed ? t("voice.bindingsInstalled") : t("voice.addBindings")}
          </Button>
          <Button icon={Copy} onClick={() => void call("app.copyText", status.hyprland.text).then(() => push("success", t("voice.copied")))}>
            {t("voice.copyBindings")}
          </Button>
          <span className="faint mono" style={{ fontSize: "var(--fs-xs)" }}>
            {tildify(status.hyprland.file, home)}
          </span>
        </div>
      </div>
    </div>
  );
}
