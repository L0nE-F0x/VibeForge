import { spawn } from "node:child_process";
import { Notification } from "electron";
import { noteInWindow, openNote, type NoteTarget } from "./guards.js";
import type { MainContext } from "./main-context.js";

/** A desktop notification's words, and where a click on it goes. */
export interface Note extends NoteTarget {
  title: string;
  body: string;
  /** No sound from the desktop, whatever Settings say. */
  silent?: boolean;
  /** On the desktop even while VibeForge is in use (Settings' test button). */
  always?: boolean;
}

export type Notify = (note: Note) => void;

/** Builds notify-send arguments, ending flags with `--` before user/run text. */
export function notifySendArgs(note: Pick<Note, "title" | "body">): string[] {
  return ["-a", "VibeForge", "--", note.title, note.body];
}

/**
 * Desktop notifications; clicking one brings VibeForge up on the run or workspace it is about.
 * Where Electron can't show them, notify-send does, without the click.
 */
export function desktopNotifier(ctx: MainContext): Notify {
  // Held until closed, so each one's click handler stays alive.
  const notifications = new Set<Notification>();
  return (note) => {
    const win = ctx.win;
    const inUse = Boolean(win && !win.isDestroyed() && win.isVisible() && win.isFocused());
    const inWindow = noteInWindow(note, inUse);
    if (inWindow) {
      ctx.notice(inWindow);
      return;
    }
    if (Notification.isSupported()) {
      // VibeForge plays its own sounds, so the desktop's would be a second one for the same moment.
      const silent = note.silent === true || Boolean(ctx.service?.getSettings().sounds.on);
      // The icon in the theme's colours, the one the tray and the launcher show too.
      const notification = new Notification({ title: note.title, body: note.body, icon: ctx.brandIcon ?? ctx.iconPath, silent });
      notifications.add(notification);
      notification.on("click", () => {
        ctx.focusWindow();
        openNote(note, ctx.send);
      });
      notification.on("close", () => notifications.delete(notification));
      notification.show();
      return;
    }
    const child = spawn("notify-send", notifySendArgs(note), { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  };
}
