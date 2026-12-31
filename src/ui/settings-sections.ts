import { Activity, AudioLines, Bell, Cpu, Download, FolderOpen, HardDrive, Laptop, LifeBuoy, MessagesSquare, Mic, MousePointerClick, PanelLeft, Palette, Power, Server, ShieldCheck, Smartphone, SquareTerminal, Users, Volume2, type LucideIcon } from "lucide-react";
import type { Key } from "./i18n/index.js";

/**
 * The sections of Settings, in page order. The page's own list, Ctrl+K and links from elsewhere
 * all use these, so a section is reachable by name from anywhere. Each heading has the id
 * `settings-<id>`.
 */
export const SETTINGS_SECTIONS = [
  { id: "appearance", icon: Palette, label: "settings.appearance" },
  { id: "security", icon: ShieldCheck, label: "security.title" },
  { id: "rail", icon: PanelLeft, label: "settings.rail" },
  { id: "defaults", icon: SquareTerminal, label: "settings.defaults" },
  { id: "accounts", icon: Users, label: "accounts.title" },
  { id: "together", icon: MessagesSquare, label: "settings.together" },
  { id: "orchestrator", icon: AudioLines, label: "orch.title" },
  { id: "local", icon: Server, label: "local.title" },
  { id: "computer-use", icon: MousePointerClick, label: "cu.title" },
  { id: "voice", icon: Mic, label: "voice.title" },
  { id: "notifications", icon: Bell, label: "settings.notifications" },
  { id: "phone", icon: Smartphone, label: "companion.title" },
  { id: "sync", icon: Laptop, label: "sync.title" },
  { id: "tray", icon: Power, label: "tray.title" },
  { id: "sounds", icon: Volume2, label: "sounds.title" },
  { id: "usage", icon: Activity, label: "settings.insights" },
  { id: "engines", icon: SquareTerminal, label: "settings.engines" },
  { id: "computer", icon: Cpu, label: "first.computer.title" },
  { id: "files", icon: FolderOpen, label: "settings.files" },
  { id: "storage", icon: HardDrive, label: "storage.title" },
  { id: "updates", icon: Download, label: "updates.title" },
  { id: "help", icon: LifeBuoy, label: "settings.help" },
] as const satisfies ReadonlyArray<{ id: string; icon: LucideIcon; label: Key }>;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["id"];

export const sectionAnchor = (id: string) => `settings-${id}`;
