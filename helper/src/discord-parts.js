// Small pieces shared by everything the bot posts with buttons.

export const EPHEMERAL = 64; // only the player who pressed sees it
export const REPLY = 4; // a new message
export const UPDATE = 7; // change the message that was clicked

export const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
export const plain = (v) => v.replace(/[\\*_~`|>#[\]]/g, "\\$&");
export const button = (label, id, style = 2) => ({ type: 2, style, label, custom_id: id });
export const rows = (buttons) => Array.from({ length: Math.ceil(buttons.length / 5) }, (_, i) => ({ type: 1, components: buttons.slice(i * 5, i * 5 + 5) }));
