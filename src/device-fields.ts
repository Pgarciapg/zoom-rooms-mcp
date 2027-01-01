// Device rows from GET /rooms/{roomId}/devices (11/25, from the 11/24 review): Zoom's documented row names a device
// `device_hostname` and its firmware `device_firmware`; older fixtures and some accounts use `name` and `firmware`.
// Every tool reads them through these two, so a live row is never shown as an unnamed device with no firmware.

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : v == null || typeof v === "object" ? "" : String(v));

export const deviceName = (d: Record<string, unknown>): string => str(d.name) || str(d.device_hostname);
export const deviceFirmware = (d: Record<string, unknown>): string => str(d.firmware) || str(d.device_firmware);
/** Firmware strings that say nothing about the version. */
// Matched with spaces removed, so "Not available" and "N / A" are placeholders too (Codex review of 97c40a2).
const NO_FIRMWARE = /^(n\/?a|unknown|none|null|undefined|notavailable|unavailable|notreported|notsupported|tbd|-|0|0\.0|0\.0\.0)$/i;
/** The firmware as written, or null when it is missing or a placeholder. */
// Spaces are ignored when spotting a placeholder, so "N / A" is one too (Codex review of 2e6e54d).
// A version has a digit that is not zero: "N.A.", "not_available", "00" and "0.0.0.0" are placeholders (Sonnet, 9e5bcc9).
export const realFirmware = (f: string | null | undefined): string | null =>
  f && /[1-9]/.test(f) && !NO_FIRMWARE.test(f.replace(/\s+/g, "")) ? f.trim() : null;
/** Two firmware strings name the same version when they differ only in case or spacing ("V 1.8" is "v1.8"). */
// Runs of spaces count as one and a space after a leading "v" is dropped; "1.8 1" and "1.81" stay apart (Sonnet, 2b62a7a).
export const firmwareKey = (f: string): string => f.toLowerCase().replace(/\s+/g, " ").trim().replace(/^v /, "v");

/** Model text that says nothing about the model ("Unknown", "N / A", "Not available"); spaces are ignored. */
const PLACEHOLDER = /^(n\/?a|unknown|none|null|undefined|other|generic|notavailable|tbd|-+|\?+|0)$/i;
// Text with no letter or digit ("-- / --") is a placeholder too (Codex review of df25e7e).
export const NO_MODEL = { test: (m: string): boolean => !/[\p{L}\p{N}]/u.test(m) || PLACEHOLDER.test(m.replace(/\s+/g, "")) };
/** A model or name that only says what kind of device it is ("Display", "Touch Panel") is not a model. */
export const GENERIC_DEVICE = /^(device|display|screen|tv|camera|cam|speaker|speakers|audio|mic|microphone|controller|touch ?panel|zoom rooms controller|zoom rooms)$/i;
const isGeneric = (m: string) => GENERIC_DEVICE.test(m.replace(/\s+/g, " ").trim());
/** The model Zoom reports for a device (`device_model`, or `model` on older rows), or "" when it gives none. A
 *  placeholder or a generic word in one field never hides a real model in the other (Codex review of 1d5c655; Sonnet
 *  review of 14f3f0d, 12/7). */
export const deviceModel = (d: Record<string, unknown>): string => {
  const both = [str(d.device_model), str(d.model)].filter((m) => m && !NO_MODEL.test(m));
  return both.find((m) => !isGeneric(m)) ?? both[0] ?? "";
};
