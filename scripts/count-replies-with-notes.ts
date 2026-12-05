// Read only. Counts waiting review replies whose text looks like model notes (FX5). Prints counts and reply ids, never text.
//   DATABASE_URL=... pnpm tsx scripts/count-replies-with-notes.ts
import { createDb } from "../packages/db/src";
import { countRepliesWithNotes } from "../packages/core/src/reviews/ai-draft-guard";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const { db, sql } = createDb(url);
const r = await countRepliesWithNotes(db);
console.log(`inspected ${r.inspected} waiting replies, flagged ${r.flagged}`);
for (const id of r.flaggedIds) console.log(id);
await sql.end();
