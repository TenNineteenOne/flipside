/**
 * The viewport rules TS and CSS share. CSS can't import these: components/feed/feed.css and
 * components/shell/shell.css repeat them by hand, and lib/breakpoints.test.ts checks every copy.
 */

/** The desktop Feed layout and the shell's rail. */
export const DESKTOP_QUERY = "(width >= 900px) and (height >= 540px)"
/** The tablet Feed layout, where the desktop rule doesn't apply (CSS writes it as 640px <= width < 900px). */
export const TABLET_QUERY = "(width >= 640px) and (height >= 680px)"
/** Phones in landscape: no challenge or playlist line on the Snap feed, so the toast goes top right under the top bar. */
export const SHORT_QUERY = "(height < 480px)"
/** Too short for the Snap cards' preview rows at any width (feed.css hides them by ev-page container height). */
export const NO_ROWS_QUERY = "(height < 400px)"
