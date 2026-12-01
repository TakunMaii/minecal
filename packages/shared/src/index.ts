/**
 * `@minecal/shared` — the part of MineCal that every client and the server agree
 * on.
 *
 * Contains the domain model, the hybrid logical clock behind conflict
 * resolution, the field-level last-writer-wins merge, recurrence expansion, and
 * the `Replica` that materialises an op log into readable state.
 *
 * Nothing in here touches the network, the filesystem or the DOM, so the same
 * code runs in a browser tab, inside the Tauri webview, and on the server.
 */

export * from './types.ts';
export * from './date.ts';
export * from './ids.ts';
export * from './hlc.ts';
export * from './lww.ts';
export * from './ordering.ts';
export * from './recurrence.ts';
export * from './replica.ts';
export * from './mutations.ts';
export * from './smart-date.ts';
