'use strict';

/**
 * One-off backfill: recompute `users/{id}.totalGenerations` from the user's
 * completed generation tasks.
 *
 * Why this exists: `totalGenerations` used to be initialized to 0 at account
 * creation and was never incremented, so the admin dashboard's
 * "Total Generations" card always showed 0. generation.service.js now
 * increments it atomically when a task settles as completed; this script
 * fixes accounts whose generations ran before that fix.
 *
 * Usage (inside the backend container — the service account is already
 * mounted at $GOOGLE_APPLICATION_CREDENTIALS):
 *
 *   docker compose exec app node src/scripts/backfill-total-generations.js
 *
 * Dry run (prints what would change, writes nothing):
 *
 *   docker compose exec -e DRY_RUN=1 app node src/scripts/backfill-total-generations.js
 *
 * Locally (from the functions folder, with the key at the repo root):
 *
 *   PowerShell:
 *     $env:GOOGLE_APPLICATION_CREDENTIALS="..\service-account-key.json"
 *     node src/scripts/backfill-total-generations.js
 *
 * Safe to re-run: it never lowers a counter, it only raises it to the number
 * of completed tasks found on the account.
 */

const { db } = require('../config/firebase');

const PAGE_SIZE = 200;
const DRY_RUN =
  process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true';

/** Count tasks that finished successfully (failed tasks don't count). */
async function countCompletedTasks(userRef) {
  const snap = await userRef
    .collection('tasks')
    .where('status', '==', 'completed')
    .count()
    .get();
  return snap.data().count;
}

async function backfill() {
  console.log(
    `[backfill] starting${DRY_RUN ? ' (DRY RUN — no writes)' : ''}`
  );

  let scanned = 0;
  let updated = 0;
  let unchanged = 0;
  let errors = 0;
  let lastDoc = null;

  for (;;) {
    let query = db.collection('users').orderBy('__name__').limit(PAGE_SIZE);
    if (lastDoc) query = query.startAfter(lastDoc);

    const usersSnap = await query.get();
    if (usersSnap.empty) break;

    for (const userDoc of usersSnap.docs) {
      scanned++;
      const current = Number(userDoc.data().totalGenerations) || 0;

      let completedTasks = 0;
      try {
        completedTasks = await countCompletedTasks(userDoc.ref);
      } catch (e) {
        console.error(
          `[backfill] ${userDoc.id}: could not count tasks — ${e.message}`
        );
        errors++;
        continue;
      }

      // Never lower an existing counter: older generations may predate the
      // per-task records this script counts.
      const desired = Math.max(current, completedTasks);
      if (desired === current) {
        unchanged++;
        continue;
      }

      if (!DRY_RUN) {
        await userDoc.ref.update({ totalGenerations: desired });
      }
      updated++;
      console.log(`[backfill] ${userDoc.id}: ${current} → ${desired}`);
    }

    lastDoc = usersSnap.docs[usersSnap.docs.length - 1];
    if (usersSnap.size < PAGE_SIZE) break;
  }

  console.log(
    `[backfill] done — scanned ${scanned}, updated ${updated}, ` +
      `unchanged ${unchanged}, errors ${errors}${DRY_RUN ? ' (dry run)' : ''}`
  );
}

backfill()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[backfill] failed:', err);
    process.exit(1);
  });
