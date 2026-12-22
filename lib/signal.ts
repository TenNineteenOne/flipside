/**
 * The verdicts a listener gives in the Feed, as POST /api/feedback takes them and the feedback
 * controller holds them: Like, Pass ("Less like this") and Dismiss. Missing = undecided.
 * Not History's row state: there "skip" means Unrated and a Dismiss is "dismissed" (HistorySignal).
 */
export type Signal = "thumbs_up" | "thumbs_down" | "skip"

export const isSignal = (s: unknown): s is Signal => s === "thumbs_up" || s === "thumbs_down" || s === "skip"

/**
 * A History row's state (lib/history/query.ts): the feedback signal when there is one, else
 * "dismissed" for a Dismiss (skip_at), else "skip", which here means Unrated (seen, no verdict).
 */
export type HistorySignal = "thumbs_up" | "thumbs_down" | "skip" | "dismissed"
