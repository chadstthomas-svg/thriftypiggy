import { fileURLToPath } from 'node:url';
import { createConnections } from './connections/index.mjs';
import { connectZcode, disconnectZcode, zcodeStatus } from './connections/zcode.mjs';
import { welcomeAgain } from './settings.mjs';

// Connects ZCode's providers from the command line. --restore puts ZCode and every other connected
// app back the way they were; setup runs that before it removes the program.
const restore = process.argv.includes('--restore');
const dryRun = process.argv.includes('--dry-run');

try {
  if ((await zcodeStatus()).found) {
    const report = await (restore ? disconnectZcode : connectZcode)({ dryRun });
    for (const [providerId, outcome] of report) console.log(`${providerId}: ${outcome}`);
    if (dryRun) console.log('Dry run: nothing was changed.');
    else if (report.some(([, outcome]) => /^(?:routed|restored)/.test(outcome))) console.log('ZCode provider settings updated (backup in ~/.zcode/backup). Restart ZCode to load them.');
    else console.log('Nothing to change.');
  } else console.log('ZCode was not found on this PC.');
  if (restore && !dryRun) {
    const data = process.env.GATEWAY_DATA_DIR || fileURLToPath(new URL('./data', import.meta.url));
    const { problems } = await createConnections({ path: `${data}/connections.json` }).restoreAll();
    welcomeAgain(`${data}/settings.json`);
    if (problems.length) throw new Error(problems.join(' '));
  }
} catch (error) {
  console.error(`ZCode provider update failed: ${error.message}`);
  process.exitCode = 1;
}
