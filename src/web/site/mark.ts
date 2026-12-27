/** The Profile Pilot mark: a pilot flame inside a text bubble. */
const draw = (bubble: string, core: string) =>
  `<svg viewBox="0 0 40 40" width="34" height="34" aria-hidden="true" focusable="false"><path d="M9 3h22a6 6 0 0 1 6 6v17a6 6 0 0 1-6 6H18l-8.4 6.2c-.7.5-1.6 0-1.6-.8V32A6 6 0 0 1 3 26V9a6 6 0 0 1 6-6z" fill="${bubble}"/><path d="M20.6 6.6c.5 3.6 6.9 6.2 6.9 12.5 0 4.6-3.3 8-7.5 8s-7.5-3.3-7.5-7.7c0-3.2 1.9-5.2 3.2-7.1.5 1.5 1.2 2.3 2.2 2.7-.6-3.2.4-6.3 2.7-8.4z" fill="#6f9bff"/><path d="M20.2 15.6c.3 1.9 3.3 3 3.3 6.1 0 2.2-1.5 3.7-3.5 3.7s-3.5-1.5-3.5-3.6c0-2.5 2.7-3.5 3.7-6.2z" fill="${core}"/></svg>`;

export const MARK = draw("#16181d", "#fff");
/** For dark backgrounds. */
export const MARK_LIGHT = draw("#fff", "#16181d");
