// A call with Viby from the phone: what the phone is told about it, and Viby's voice as a file the
// phone can play. The call itself is the desktop's (electron/call.ts), heard and spoken through the phone.

import type { CallPhase } from "../shared/api.js";

/** The call as the phone sees it, polled while it is on. */
export interface PhoneCallState {
  on: boolean;
  phase: CallPhase;
  /** What the computer heard last, and what Viby said last. */
  heard: string;
  said: string;
  /** A plan waits for Go: saying "go" or "cancel" answers it. */
  waiting: boolean;
  muted: boolean;
  /** The phone should not send what it hears: Viby is thinking or speaking. */
  deaf: boolean;
  /** Something for the phone to play now (GET /api/call/audio?id=), then say it has played. */
  audio: string | null;
  /** Optional live activity label while Viby is thinking (e.g. "Inspecting …", "Verifying …"). */
  activity?: string;
  /** Why the call ended or what went wrong, in the computer's words. */
  error: string | null;
}

/** Longest line Viby is given to say in one piece on the phone. */
export const PHONE_SAY_MAX = 4000;

/** Raw 16-bit mono audio as a WAV file, at the rate the voice speaks in. */
export function wavOf(pcm: Uint8Array, rate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** How long a WAV of `bytes` of audio plays, in ms. */
export function playMs(bytes: number, rate: number): number {
  return Math.round((bytes / 2 / Math.max(1, rate)) * 1000);
}
