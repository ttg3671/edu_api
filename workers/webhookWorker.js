import { Worker } from 'bullmq';
import redisClient from '../config/redis.js';
import dbConnectionPromise from '../config/db.js';
import Stripe from 'stripe';
import { STRIPE_SECRET_KEY } from '../config/env.js';
import logger from '../libs/logger.js';
import { clearCache } from '../utils/cache.js';
import socketIO from '../config/socket.js';

const stripe = new Stripe(STRIPE_SECRET_KEY);

const notifyUser = (userId, deviceId, event, data) => {
  try {
    // Use the new notify method which handles both direct emit and Redis broadcast
    if (userId) {
      socketIO.notify(`user_${userId}`, event, data);
      logger.info(`Socket notification sent to all devices of user ${userId}: ${event}`);
    } else if (deviceId) {
      socketIO.notify(`device_${deviceId}`, event, data);
      logger.info(`Socket notification sent to specific device ${deviceId}: ${event}`);
    }
  } catch (err) {
    logger.error(`Socket notification failed: ${err.message}`);
  }
};

const invalidateUserCache = async (userId) => {
  if (!userId) return;
    try {
      await Promise.all([
        clearCache(`user_profile:${userId}`),
        clearCache(`user_profiles:${userId}`),
        clearCache(`user_subscriptions_list:${userId}:*`),
        clearCache("cache:/api/v1/users/home*")
      ]);
       
      logger.info(`Invalidated profile and subscription caches for user: ${userId}`);
    } catch (err) {     
      logger.error(`Cache invalidation failed for user ${userId}: ${err.message}`);
    }
};

const getUserIdByStripeSubId = async (db, stripeSubId) => {
  const [[sub]] = await db.query(
    "SELECT user_id FROM user_subscriptions WHERE stripe_sub_id = ?",
    [stripeSubId]
  );
  return sub?.user_id;
};

// Since Stripe API 2025-03-31 (this SDK pins 2026-02-25.clover) `invoice.subscription`
// moved to `invoice.parent.subscription_details.subscription`. Support both shapes.
const getInvoiceSubscriptionId = (invoice) => {
  const sub = invoice.parent?.subscription_details?.subscription ?? invoice.subscription;
  return typeof sub === 'string' ? sub : sub?.id || null;
};

const worker = new Worker('stripe-webhooks', async (job) => {
  const { event } = job.data;
  const db = await dbConnectionPromise;

  logger.info(`Processing Stripe event: ${event.type} [Job ID: ${job.id}]`);

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        if (session.mode === 'subscription') {
          const userId = session.metadata.user_id;
          const planId = session.metadata.plan_id;
          const stripeSubId = session.subscription;
          
          if (!userId || !planId || !stripeSubId) {
            logger.warn(`Missing metadata in checkout session: ${session.id}`);
            break;
          }

          const subscription = await stripe.subscriptions.retrieve(stripeSubId);
          let periodEnd = subscription.items?.data[0]?.current_period_end || null;
          
          await db.query(
            `INSERT INTO user_subscriptions 
            (user_id, plan_id, stripe_sub_id, status, current_period_end) 
            VALUES (?, ?, ?, ?, FROM_UNIXTIME(?))
            ON DUPLICATE KEY UPDATE 
            status = VALUES(status), 
            current_period_end = VALUES(current_period_end),
            plan_id = VALUES(plan_id)`,
            [userId, planId, stripeSubId, subscription.status, periodEnd]
          );

          logger.info(`Inserted/Updated subscription for user ${userId}`);
          await invalidateUserCache(userId);
          const isTrial = subscription.status === 'trialing';
          notifyUser(userId, session.metadata?.device_id, 'payment_success', {
            message: isTrial
              ? 'Your free trial has started!'
              : 'Your payment was successful!',
            status: subscription.status,
            plan_id: planId,
            trial_end: subscription.trial_end || null
          });
        }
        break;
      }

      case 'customer.subscription.created': {
        const subscription = event.data.object;
        let userId = subscription.metadata?.user_id;
        let planId = subscription.metadata?.plan_id;

        if (!userId && subscription.customer) {
          // Fallback to searching by email if possible, or stripe_customer_id if it exists
          const customer = await stripe.customers.retrieve(subscription.customer);
          const [[user]] = await db.query(
            "SELECT id FROM users WHERE email = ?",
            [customer.email]
          );
          if (user) userId = user.id;
        }

        if (!userId) {
          logger.warn(`customer.subscription.created: No userId found for subscription ${subscription.id}`);
          break;
        }

        if (!planId) {
          const stripePriceId = subscription.items.data[0].price.id;
          const [[plan]] = await db.query("SELECT id FROM plans WHERE stripe_price_id = ?", [stripePriceId]);
          planId = plan?.id;
        }

        await db.query(
          `INSERT INTO user_subscriptions 
          (user_id, plan_id, stripe_sub_id, status, current_period_end) 
          VALUES (?, ?, ?, ?, FROM_UNIXTIME(?))
          ON DUPLICATE KEY UPDATE 
          status = VALUES(status), 
          current_period_end = VALUES(current_period_end),
          plan_id = VALUES(plan_id)`,
          [userId, planId, subscription.id, subscription.status, subscription.items?.data[0]?.current_period_end || null]
        );

        logger.info(`Created subscription for user ${userId}`);
        await invalidateUserCache(userId);
        break;
      }

      case 'customer.subscription.updated': {
        const subscription = event.data.object;
        
        await db.query(
          `UPDATE user_subscriptions SET 
          status = ?, 
          current_period_end = FROM_UNIXTIME(?),
          cancel_at_period_end = ?
          WHERE stripe_sub_id = ?`,
          [
            subscription.status, 
            subscription.items?.data[0]?.current_period_end || null, 
            subscription.cancel_at_period_end ? 1 : 0,
            subscription.id
          ]
        );

        const userId = await getUserIdByStripeSubId(db, subscription.id);
        await invalidateUserCache(userId);
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object;
        const userId = await getUserIdByStripeSubId(db, subscription.id);
        
        await db.query(
          "UPDATE user_subscriptions SET status = 'canceled' WHERE stripe_sub_id = ?",
          [subscription.id]
        );
        
        await invalidateUserCache(userId);
        notifyUser(userId, subscription.metadata?.device_id, 'subscription_canceled', {
          message: 'Your subscription was canceled!',
           status: subscription.status
        });
        break;
      }

      case 'invoice.payment_succeeded': {
        const invoice = event.data.object;
        const subId = getInvoiceSubscriptionId(invoice);
        if (subId) {
          const subscription = await stripe.subscriptions.retrieve(subId);

          await db.query(
            `UPDATE user_subscriptions SET
            status = ?,
            current_period_end = FROM_UNIXTIME(?)
            WHERE stripe_sub_id = ?`,
            [subscription.status, subscription.items?.data[0]?.current_period_end || null, subId]
          );

          const userId = await getUserIdByStripeSubId(db, subId);
          await invalidateUserCache(userId);

          // The €0 invoice issued when a trial starts is not a real payment
          if (invoice.amount_paid === 0) break;

          notifyUser(userId, subscription.metadata?.device_id, 'payment_success', {
            message: 'Your subscription payment was successful!',
            status: subscription.status
          });
        }
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        const subId = getInvoiceSubscriptionId(invoice);
        if (subId) {
          await db.query(
            "UPDATE user_subscriptions SET status = 'past_due' WHERE stripe_sub_id = ?",
            [subId]
          );

          const userId = await getUserIdByStripeSubId(db, subId);
          await invalidateUserCache(userId);

          // Retrieve subscription to get metadata (device_id)
          const subscription = await stripe.subscriptions.retrieve(subId);
          
          notifyUser(userId, subscription.metadata?.device_id, 'payment_failed', {
            message: 'Your payment failed. Please update your payment method.',
            status: 'past_due'
          });
        }
        break;
      }
      
      case 'customer.subscription.trial_will_end': {
        // Stripe sends this 3 days before the trial converts to a paid subscription
        const subscription = event.data.object;
        const userId = await getUserIdByStripeSubId(db, subscription.id);
        notifyUser(userId, subscription.metadata?.device_id, 'trial_will_end', {
          message: 'Your free trial ends soon. Your subscription will start automatically.',
          status: subscription.status,
          trial_end: subscription.trial_end
        });
        break;
      }

      default:
        logger.info(`Unhandled event type in worker: ${event.type}`);
    }
  } catch (error) {
    logger.error(`Error processing job ${job.id} (${event.type}):`, error);
    throw error;
  }
}, { 
  connection: redisClient,
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 500 }
});

worker.on('completed', (job) => logger.info(`Stripe webhook job ${job.id} completed successfully`));
worker.on('failed', (job, err) => {
  logger.error(`Stripe webhook job ${job.id} failed: ${err.message}`);
});

export default worker;
