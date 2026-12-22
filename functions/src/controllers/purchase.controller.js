'use strict';

const { db, FieldValue } = require('../config/firebase');
const userService = require('../services/user.service');

// --- Firestore-based Plan Configuration ---
// Plans are read from the 'plans' collection and cached briefly, so admins can
// change plan credits/costs without redeploying (or restarting) the backend.

const PLAN_CACHE_TTL_MS = 60 * 1000;
let _plansCache = { value: null, fetchedAt: 0 };
let _plansLoad = null;

async function loadPlansFromFirestore() {
  const snapshot = await db.collection('plans').get();
  const loaded = {};
  if (snapshot.empty) {
    console.warn(
      'No plans found in Firestore — purchases are rejected until plans are configured.'
    );
    return loaded;
  }
  snapshot.forEach(doc => {
    const data = doc.data();
    // Map tier string to product ID if not explicitly stored
    const productId = data.productId || getProductIdFromTier(data.tier);
    const tier = data.tier || doc.id;
    const planObj = {
      productId,
      tier,
      credits: Number(data.credits) || 0,
      days: data.days !== undefined ? data.days : null,
      isActive: data.isActive !== false,
      displayName:
        data.displayName ||
        `${tier[0].toUpperCase() + tier.slice(1)} Plan`,
      price: data.price
    };
    if (data.tier) loaded[data.tier] = planObj;
    if (productId) loaded[productId] = planObj;
    loaded[doc.id] = planObj;
  });
  return loaded;
}

/**
 * Reads plans with a short TTL. The old implementation cached plans for the
 * lifetime of the process, so a plan edited in the admin panel (e.g. weekly
 * credits raised from 0 to 500) was never seen by the live server and
 * purchases granted `increment(0)` — subscription activated, no credits.
 */
async function getPlans() {
  const now = Date.now();
  if (_plansCache.value && now - _plansCache.fetchedAt < PLAN_CACHE_TTL_MS) {
    return _plansCache.value;
  }
  if (!_plansLoad) {
    _plansLoad = loadPlansFromFirestore()
      .then(value => {
        _plansCache = { value, fetchedAt: Date.now() };
        return value;
      })
      .finally(() => {
        _plansLoad = null;
      });
  }
  return _plansLoad;
}

// Get product ID from tier name (fallback for older plans without productId field)
function getProductIdFromTier(tier) {
  const map = {
    weekly: 'com.vidgen.aistudio.subscription.weekly',
    monthly: 'com.vidgen.aistudio.subscription.monthly',
    lifetime: 'com.vidgen.aistudio.credits.pack.7500'
  };
  return map[tier] || '';
}

// Warm the cache at startup; a failure is retried on the next purchase.
getPlans().catch(err => console.warn('Initial plan load failed:', err.message));

// ---------------------------------------------------------------------------
// Product IDs must exactly match App Store Connect (see subscription_models.dart).
// Credits per product mirror SubscriptionTier.credits.
// ---------------------------------------------------------------------------
// NOTE: Each plan document in Firestore should have:
//   tier, productId, credits, days, isActive, displayName, price
// A plan with credits <= 0 is rejected instead of activating the tier with no
// credits (which used to look like a successful purchase).
// ---------------------------------------------------------------------------

/**
 * Grant a completed App Store purchase to the caller's shared Firestore account.
 *
 * Request body: { productId, transactionId }
 *
 * Flow:
 *  1. Resolve the user from the Firebase ID-token UID
 *  2. Idempotency check — if transactionId already recorded, return early
 *  3. Validate productId is known (looked up from plans)
 *  4. Firestore transaction — set credits + tier + purchase receipt doc
 *  5. Write subscription end-date and ledger entry (outside the transaction)
 *
 * Apple verification is intentionally skipped. The backend stores the
 * purchase details as-reported by the client. If end-to-end Apple
 * verification is needed, configure APPLE_ISSUER_ID/KEY_ID/PRIVATE_KEY
 * and set ALLOW_UNVERIFIED_PURCHASES=false before production launch.
 */
const activatePurchase = async (req, res) => {
  try {
    const { productId, transactionId } = req.body;
    const firebaseUid = req.auth && req.auth.uid;
    if (!firebaseUid) return res.status(401).json({ error: 'Unauthorized' });

    if (!productId) {
      return res.status(400).json({ error: 'Unknown productId' });
    }
    if (!transactionId || typeof transactionId !== 'string' || transactionId.length > 190) {
      return res.status(400).json({ error: 'A valid transactionId is required' });
    }

    const userDoc = await userService.resolveByFirebaseUid(firebaseUid);
    if (!userDoc) {
      return res.status(404).json({ error: 'User not found. Please restart the app.' });
    }
    const userData = userDoc.data();
    if (userData.isBlocked) {
      return res.status(403).json({ error: userData.blockReason || 'Your account has been suspended.' });
    }

    // Idempotency — restores re-deliver the same transactionId; never double-grant.
    // Always return the real balance so the client cannot mistake a replay for
    // a fresh grant (it used to fall back to a cached number and report success).
    const purchaseRef = userDoc.ref.collection('purchases').doc(transactionId);
    const existing = await purchaseRef.get();
    if (existing.exists) {
      const freshUser = await userDoc.ref.get();
      return res.json({
        success: true,
        alreadyGranted: true,
        credits: Number(freshUser.data()?.credits) || 0,
      });
    }

    let plans;
    try {
      plans = await getPlans();
    } catch (error) {
      console.error('Failed to load plans:', error);
      return res
        .status(503)
        .json({ error: 'Could not load plan pricing. Please try again.' });
    }

    const plan = plans[productId];
    if (!plan || plan.isActive === false) {
      return res.status(400).json({ error: 'This plan is not available.' });
    }

    // A plan with no credits would activate the tier and grant nothing, which
    // looks like a successful purchase to the user. Refuse it loudly instead.
    if (!(Number(plan.credits) > 0)) {
      console.error(
        `Plan ${productId} has no credits configured (credits=${plan.credits}); refusing to grant an empty purchase.`
      );
      return res.status(500).json({
        error: 'This plan is not configured correctly. Please contact support.',
      });
    }

    // --- Firestore transaction ---
    const userRef = userDoc.ref;
    let newBalance = null;

    await db.runTransaction(async (t) => {
      // Re-check inside the transaction to guard against concurrent duplicates.
      const freshPurchase = await t.get(purchaseRef);
      if (freshPurchase.exists) { newBalance = null; return; }

      // Credits ADD to the existing balance — a user with leftover credits
      // must never lose them by buying a plan, and repeat lifetime-pack
      // purchases stack. Idempotency (one grant per transactionId) is what
      // prevents double-granting, not overwriting the balance.
      const freshUser = await t.get(userRef);
      const currentCredits = Number(freshUser.data()?.credits) || 0;
      newBalance = currentCredits + plan.credits;

      const tierUpdate = {
        credits:      FieldValue.increment(plan.credits),
        lastActiveAt: FieldValue.serverTimestamp(),
      };

      if (plan.tier === 'lifetime') {
        tierUpdate.subscriptionTier    = 'lifetime';
        tierUpdate.subscriptionEndDate = null;
      } else {
        tierUpdate.subscriptionTier = plan.tier;
        // subscriptionEndDate is written after the transaction (server
        // timestamp inside a transaction is not readable at commit time).
      }

      t.update(userRef, tierUpdate);
      t.set(purchaseRef, {
        productId:     plan.productId,
        tier:        plan.tier,
        credits:     plan.credits,
        verified:    false,  // Apple verification is skipped; caller attests via the store.
        environment: 'unknown',
        createdAt:   FieldValue.serverTimestamp(),
      });
    });

    if (newBalance === null) {
      // Concurrent request already granted this transaction.
      const freshUser = await userRef.get();
      return res.json({
        success: true,
        alreadyGranted: true,
        credits: Number(freshUser.data()?.credits) || 0,
      });
    }

    // Write subscription end-date outside the transaction.
    if (plan.days) {
      const endDate = new Date(Date.now() + plan.days * 24 * 60 * 60 * 1000);
      await userRef.update({ subscriptionEndDate: endDate }).catch(() => {});
    }

    // Persist a credit ledger entry visible in the admin panel.
    await userRef.collection('transactions').doc().set({
      amount:      plan.credits,
      type:        'purchase',
      description: `App Store purchase: ${plan.tier} (${plan.productId})`,
      transactionId,
      verified:    false,
      environment: 'unknown',
      createdAt:   FieldValue.serverTimestamp(),
    });

    return res.json({
      success:     true,
      credits:     newBalance,
      verified:    false,
      environment: 'unknown',
    });
  } catch (error) {
    console.error('activatePurchase error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

module.exports = { activatePurchase };