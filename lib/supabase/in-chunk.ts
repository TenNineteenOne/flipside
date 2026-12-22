/**
 * Most ids one `.in()` filter may carry. PostgREST takes the list in the URL, and hosted Supabase answers a
 * 520 once the URL and headers pass 16 KB (supabase.com/docs/guides/troubleshooting/fixing-520-errors-in-the-database-rest-api-Ur5-B2).
 * supabase-js encodes a uuid list at about 39 bytes per id: 200 is about 8 KB, 500 about 19.6 KB. The local verify
 * stack's /rest/v1 proxy refuses 500 uuids too (431), while PostgREST itself takes them.
 */
export const IN_CHUNK = 200
