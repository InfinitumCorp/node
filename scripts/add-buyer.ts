// Issue a data-license key: node scripts/add-buyer.ts "<buyer name>" <license-ref> connectivity[,venue_activity] [--d1]
// The key is printed once and only its hash is stored.
//   default: writes to the local SQLite file (NODE_DB, default node.db)
//   --d1:    writes nothing; prints the key, the INSERT, and a shell-quoted command to run it
//            against production: npx wrangler@4 d1 execute node --remote --command '<sql>'
import { nodeSqlite } from "../src/sqlite-node.ts";
import { openStore } from "../src/store.ts";
import { USAGE, d1Insert, newBuyerKey, parseAddBuyerArgs } from "../src/buyers.ts";

let args;
try {
  args = parseAddBuyerArgs(process.argv.slice(2));
} catch (e) {
  console.error(`add-buyer: ${(e as Error).message}`);
  console.error(USAGE);
  process.exit(1);
}

if (args.d1) {
  const key = newBuyerKey();
  const { sql, command } = await d1Insert(args, key);
  console.log(`key (give to the buyer, shown once): ${key}`);
  console.log(`sql: ${sql}`);
  console.log(`run: ${command}`);
} else {
  const store = openStore(nodeSqlite(process.env.NODE_DB ?? "node.db"));
  console.log(await store.addBuyer(args.name, args.products, args.license));
}
