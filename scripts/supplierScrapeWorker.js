import 'dotenv/config';
import { runWorker } from '../src/services/supplierScraping/worker.js';
await runWorker();
// The worker has drained its scrapers and database before this resolves.
// Close the CLI even if a lazily loaded cache client retains a timer/socket.
process.exit(0);
