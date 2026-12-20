import { spawn } from "node:child_process";
import { Notification } from "electron";
import { scrubSecrets } from "../src/shared/secret-scrub.js";
import { noteInWindow, openNote, type NoteTarget } from "./guards.js";
import type { MainContext } from "./main-context.js";

// What Privacy / Streamer Mode masks in the window (src/ui/privacy.tsx), for words the main process
// puts on the desktop: notifications, and the tray's list of who is waiting.
const TAILSCALE_HOST = /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.ts\.net\b/gi;
const PRIVATE_IPV4 = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/g;
// A path in a sentence: from / or ~/, two parts or more, and not the //host/… of an address.
const PATH_IN_TEXT = /(?<![\w.:/~-])~?\/[^\s/'"`,;:)}\]]+(?:\/[^\s/'"`,;:)}\]]*)+/g;

/** Words as Privacy / Streamer Mode shows them: secrets, paths, tailnet names and private addresses masked. */
export function maskForStream(text: string): string {
  if (!text) return text;
  return scrubSecrets(text)
    .replace(PATH_IN_TEXT, (found) => (found.startsWith("~") ? "~/••••/••••" : "/••••/••••"))
    .replace(TAILSCALE_HOST, "••••••••.ts.net")
    .replace(PRIVATE_IPV4, "•••.•••.•••.•••");
}

/** A desktop notification's words, and where a click on it goes. */
export interface Note extends NoteTarget {
  title: string;
  body: string;
  /** No sound from the desktop, whatever Settings say. */
  silent?: boolean;
  /** On the desktop even while VibeForge is in use (Settings' test button). */
  always?: boolean;
  /** The window shows this one itself (a reminder's card), so nothing is added to it while it is in use. */
  onCard?: boolean;
  /** Stays on the desktop until it is answered. */
  urgent?: boolean;
}

export type Notify = (note: Note) => void;

/** Builds notify-send arguments, ending flags with `--` before user/run text. */
export function notifySendArgs(note: Pick<Note, "title" | "body" | "urgent">): string[] {
  return ["-a", "VibeForge", ...(note.urgent ? ["-u", "critical"] : []), "--", note.title, note.body];
}

/**
 * Desktop notifications; clicking one brings VibeForge up on the run or workspace it is about.
 * Where Electron can't show them, notify-send does, without the click.
 * While VibeForge is locked, never renders in-window notes, optionally redacts title/body,
 * and avoids navigating to underlying routes on click.
 */
export function desktopNotifier(
  ctx: MainContext,
  security?: { isLocked(): boolean; shouldRedactNotifications(): boolean },
): Notify {
  // Held until closed, so each one's click handler stays alive.
  const notifications = new Set<Notification>();
  return (note) => {
    const locked = Boolean(security?.isLocked() ?? ctx.isLocked());
    const win = ctx.win;
    const inUse = !locked && Boolean(win && !win.isDestroyed() && win.isVisible() && win.isFocused());
    if (inUse && note.onCard) return;
    // Streamer Mode covers the desktop too: a notification pops up on a screen being shared.
    const streaming = Boolean(ctx.service?.getSettings().security?.privacyMode);
    const words = streaming ? { title: maskForStream(note.title), body: maskForStream(note.body) } : { title: note.title, body: note.body };
    const inWindow = noteInWindow({ ...note, ...words }, inUse);
    if (inWindow) {
      ctx.notice(inWindow);
      return;
    }
    const redact = locked && (security?.shouldRedactNotifications() ?? Boolean(ctx.service?.getSettings().security.redactNotificationsWhenLocked));
    const shown = redact ? { title: ctx.words.say("main.lockedNotifyTitle"), body: ctx.words.say("main.lockedNotifyBody") } : words;
    if (Notification.isSupported()) {
      // VibeForge plays its own sounds, so the desktop's would be a second one for the same moment.
      const silent = note.silent === true || Boolean(ctx.service?.getSettings().sounds.on);
      // The icon in the theme's colours, the one the tray and the launcher show too.
      const notification = new Notification({
        title: shown.title,
        body: shown.body,
        icon: ctx.brandIcon ?? ctx.iconPath,
        silent,
        ...(note.urgent ? { urgency: "critical" as const, timeoutType: "never" as const } : {}),
      });
      notifications.add(notification);
      notification.on("click", () => {
        ctx.focusWindow();
        const lockedNow = Boolean(security?.isLocked() ?? ctx.isLocked());
        if (!lockedNow) openNote(note, ctx.send);
      });
      notification.on("close", () => notifications.delete(notification));
      notification.show();
      return;
    }
    const child = spawn("notify-send", notifySendArgs({ ...shown, urgent: note.urgent }), { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  };
}
